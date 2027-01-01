import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { bindCodexAccountEgressConfig, unbindCodexAccountEgressConfig } from "../../src/codex/account-egress-runtime";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/auth-api";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { configSchema } from "../../src/config/schema/config-schema";
import { CHECKPOINT_CONTINUATION_NOTE, encodeCompactionSummary, OPAQUE_COMPACTION_NOTE } from "../../src/responses/compaction";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import { addFinalRequestLog, type RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import { createCompactionHandoff } from "../../src/server/responses/compaction-handoff";
import { rejectedCheckpoint } from "../../src/server/responses/compaction-handoff-rejection";
import { resolveDataPlaneAdmissionSecret, type DataPlaneAdmission } from "../../src/server/auth-cors";
import { handoffPrincipal } from "../../src/server/responses/compaction-handoff-principal";
import { handoffKey, readHandoff, rememberHandoffSource, saveHandoffText } from "../../src/server/responses/compaction-handoff-store";
import { compactionRequest, drainCompactionResponseState, installCompactionHttpMock, installCompactionRoutingAclFixture,
  nativePoolConfig } from "../helpers/compaction-routing-fixtures";
import { useFixtureInferenceDns } from "../helpers/fixture-inference-dns";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

useFixtureInferenceDns(["chatgpt.com", "relay.example.test", "anthropic.example.test"]);
installCompactionRoutingAclFixture();
const originalFetch = globalThis.fetch;
let admission: DataPlaneAdmission;
let principal: string;
const source = { accountId: "pool-a", model: "gpt-6.3-astra", providerName: "openai" };
const checkpoint = { type: "compaction", id: "cmp_first", encrypted_content: "opaque-initial" };
let key: string;
const summary = "The only unpainted door is lilac.";
const later = { type: "message", role: "user", content: "Do the remaining work." };
const reply = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Opus painted it." }] };
const input = [checkpoint, reply, later];
const incompatible = { code: "compaction_model_incompatible", message: "Unsupported checkpoint", type: "invalid_request_error" };
const frame = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const stream = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });
const complete = (output: unknown[] = [], model?: string) => frame("response.completed", {
  response: { id: "resp_example", status: "completed", output, model },
});
const success = () => stream(complete());
let config: ReturnType<typeof nativePoolConfig>;
let home: TempHome;
let release: () => void;
function reset() {
  clearAccountQuota();
  clearThreadAccountMap();
  clearPoolRotationState();
  clearCodexUpstreamHealth();
  clearReasoningReplayCacheForTests();
}
beforeEach(() => {
  home = createTempHome("ocx-handoff-");
  release = acquireOwnedSpendHome();
  reset();
  config = nativePoolConfig();
  config.apiKeys = [{ id: "fixture", key: "fixture-key", name: "fixture", createdAt: "2026-01-01T00:00:00Z" }];
  config.compactionHandoff = true;
  admission = resolveDataPlaneAdmissionSecret("fixture-key", config)!;
  principal = handoffPrincipal(new Request("http://localhost/v1/responses"), config, { admission })!;
  key = handoffKey(principal, checkpoint.encrypted_content);
  config.providers.relay = { adapter: "openai-responses", baseUrl: "https://relay.example.test/v1", authMode: "key", apiKey: "relay-key" };
  config.providers.opus = { adapter: "anthropic", baseUrl: "https://anthropic.example.test", authMode: "key", apiKey: "opus-key" };
  saveCodexAccountCredential("pool-a", {
    accessToken: "pool-a-token", refreshToken: "pool-a-refresh", chatgptAccountId: "pool_acc", expiresAt: Date.now() + 3_600_000,
  });
  updateAccountQuota("pool-a", 10);
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await drainCompactionResponseState();
  reset();
  release();
  await home.removeAfterBackgroundWork();
});

function seed() {
  rememberHandoffSource(key, source);
  saveHandoffText(key, summary);
}

function intercept(answer: (index: number) => Response | Promise<Response> = success) {
  const sent: Record<string, unknown>[] = [];
  installCompactionHttpMock(config, (async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return answer(sent.length);
  }) as typeof fetch);
  return sent;
}

async function send(model = "gpt-5.5", items: unknown[] = input, extra: object = {}) {
  const req = compactionRequest({ model, stream: true, store: false, input: items, ...extra }, undefined, { "thread-id": "handoff-tests" });
  const log = { model: "", provider: "" };
  const response = await handleResponses(req, config, log, { admission });
  const body = await response.text();
  expect(JSON.stringify(log)).not.toContain(summary);
  return body;
}

test("off by default, creates no record even for a completed native checkpoint", async () => {
  delete config.compactionHandoff;
  const sent = intercept(() => stream(complete([checkpoint])));
  expect(await send(source.model, [later, { type: "compaction_trigger" }])).toContain("response.completed");
  expect(sent).toHaveLength(1);
  expect(existsSync(home.path("compaction-handoffs.sqlite"))).toBeFalse();
});

for (const terminalOnly of [true, false]) test(`native v2 capture records actual serving model, terminalOnly=${terminalOnly}`, async () => {
  const sent = intercept(() => stream(terminalOnly ? complete([checkpoint], source.model)
    : frame("response.created", { response: { model: source.model } })
      + frame("response.output_item.done", { output_index: 0, item: checkpoint }) + complete()));
  expect(await send("gpt-5.5", [later, { type: "compaction_trigger" }])).toContain("response.completed");
  expect(sent).toHaveLength(1);
  expect(readHandoff(key)).toEqual({ source });
});

for (const shape of ["http", "nested", "stream", "stream-index", "v2"] as const) test(`native first, targeted text retry for ${shape}`, async () => {
  seed();
  const sent = intercept(i => {
    if (i > 1) return success();
    if (shape === "stream") return stream(frame("response.failed", { response: { status: "failed", error: incompatible } }));
    if (shape === "stream-index") return stream(frame("error", { code: "invalid_encrypted_content", param: "input[0].encrypted_content", message: "Invalid item" }));
    const error = shape === "nested" ? { code: 400, metadata: { raw: JSON.stringify({ error: incompatible }) } } : incompatible;
    return Response.json({ error }, { status: 400 });
  });
  const items = shape === "v2" ? [...input, { type: "compaction_trigger" }] : input;
  expect(await send("gpt-5.5", items)).toContain("response.completed");
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent[0])).toContain(checkpoint.encrypted_content);
  expect(JSON.stringify(sent[0])).not.toContain(summary);
  const retry = JSON.stringify(sent[1]);
  expect(retry).not.toContain(checkpoint.encrypted_content);
  expect(retry.split(summary)).toHaveLength(2);
  expect(retry.split("Opus painted it.")).toHaveLength(2);
  expect(retry.split(later.content)).toHaveLength(2);
  expect(readHandoff(key)).toEqual({ source, text: summary });
});

test("Daybreak keeps native replay across a model switch and substitutes the summary only on rejection", async () => {
  seed();
  const alias = "gpt-daybreak-blue-latest", concrete = "gpt-6-sol";
  const sent: Record<string, unknown>[] = [];
  bindCodexAccountEgressConfig(config);
  resetCodexModelEntitlementCacheForTests();
  installCompactionHttpMock(config, (async (url, init) => {
    if (new URL(url instanceof Request ? url.url : url).pathname.endsWith("/models")) {
      return Response.json({ models: [alias, concrete].map(slug => ({
        slug, supported_in_api: true, visibility: "list", available_access_programs: { cyber: ["daybreak_blue"] },
      })) });
    }
    sent.push(JSON.parse(String(init?.body)));
    return sent.length === 2 ? Response.json({ error: incompatible }, { status: 400 }) : success();
  }) as typeof fetch);
  try {
    expect(await send(source.model, [later])).toContain("response.completed");
    expect(await send(alias)).toContain("response.completed");
    expect(sent.map(r => r.model)).toEqual([source.model, concrete, concrete]);
    for (const request of sent.slice(1)) expect(request.access_programs).toEqual({ cyber: "daybreak_blue" });
    expect(JSON.stringify(sent[1])).toContain(checkpoint.encrypted_content);
    expect(JSON.stringify(sent[1])).not.toContain(summary);
    const retry = JSON.stringify(sent[2]);
    expect(retry).not.toContain(checkpoint.encrypted_content);
    expect(retry.split(summary)).toHaveLength(2);
    expect(retry.split(later.content)).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain(OPAQUE_COMPACTION_NOTE);
  } finally {
    resetCodexModelEntitlementCacheForTests();
    unbindCodexAccountEgressConfig(config);
  }
});

test("Azure raising the output floor keeps the projected summary", async () => {
  seed();
  config.providers.relay = { ...config.providers.relay!, adapter: "azure-openai", minMaxOutputTokens: 64 };
  const sent = intercept();
  await send("relay/gpt-5.5", input, { max_output_tokens: 4 });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.max_output_tokens).toBe(64);
  expect(JSON.stringify(sent)).toContain(summary);
  expect(JSON.stringify(sent)).not.toContain(checkpoint.encrypted_content);
});

test("different Responses backend gets only text even with the same model name", async () => {
  seed();
  const sent = intercept();
  await send("relay/" + source.model);
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent)).toContain(summary);
  expect(JSON.stringify(sent)).not.toContain(checkpoint.encrypted_content);
});

test("unknown source uses note on a translated request and on explicit native rejection", async () => {
  const sent = intercept(i => i === 2 ? Response.json({ error: incompatible }, { status: 400 }) : success());
  await send("relay/model");
  await send();
  expect(sent).toHaveLength(3);
  expect(JSON.stringify(sent[0])).toContain(OPAQUE_COMPACTION_NOTE);
  expect(JSON.stringify(sent[1])).toContain(checkpoint.encrypted_content);
  expect(JSON.stringify(sent[2])).toContain(OPAQUE_COMPACTION_NOTE);
  expect(JSON.stringify(sent)).not.toContain(CHECKPOINT_CONTINUATION_NOTE);
});

const answer = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
function opusAnswer(text: string) {
  return Response.json({ id: "msg_opus", type: "message", role: "assistant", model: "claude-opus-4-6",
    content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 32, output_tokens: 7 } });
}

test("Astra → Opus → ChatGPT keeps the original until a new Opus checkpoint takes over", async () => {
  rememberHandoffSource(key, source);
  const nextSummary = "The new checkpoint includes the painted door.";
  const sent = intercept(i => {
    if (i === 1) return stream(complete([answer(summary)]));
    if (i === 2) return opusAnswer("Opus painted it.");
    if (i === 4) return opusAnswer(nextSummary);
    return success();
  });
  const body = await send("opus/claude-opus-4-6", [checkpoint, later], { stream: false });
  expect(body).toContain("Opus painted it.");
  expect(body).not.toContain(summary);
  expect(sent).toHaveLength(2);
  expect(sent[0]!.model).toBe(source.model);
  expect(JSON.stringify(sent[0])).not.toContain(later.content);
  expect(JSON.stringify(sent[1])).toContain(summary);
  expect(JSON.stringify(sent[1])).not.toContain(checkpoint.encrypted_content);
  expect(JSON.stringify(sent[1])).not.toContain(OPAQUE_COMPACTION_NOTE);
  expect(readHandoff(key)?.text).toBe(summary);
  await send("gpt-5.5");
  expect(JSON.stringify(sent[2])).toContain(checkpoint.encrypted_content);
  expect(JSON.stringify(sent[2])).not.toContain(summary);
  expect(JSON.stringify(sent[2]).split("Opus painted it.")).toHaveLength(2);
  const compacted = await send("opus/claude-opus-4-6", [...input, { type: "compaction_trigger" }], { stream: false });
  expect(JSON.stringify(sent[3])).toContain(summary);
  expect(compacted).toContain(encodeCompactionSummary(nextSummary));
  const updated = JSON.parse(compacted).output.find((item: { type: string }) => item.type === "compaction");
  await send(source.model, [updated, later]);
  expect(sent).toHaveLength(5);
  const wire = JSON.stringify(sent[4]);
  expect(wire).toContain(nextSummary);
  expect(wire).not.toContain(checkpoint.encrypted_content);
  expect(wire).not.toContain(summary);
});

test("previous_response_id restores original checkpoint instead of wire projection", async () => {
  seed();
  const sent = intercept(i => i === 1 ? stream(complete([reply])) : success());
  const response = await send("relay/model", [checkpoint, later], { store: true });
  expect(response).toContain("resp_example");
  await send("gpt-5.5", [{ role: "user", content: "Another turn" }], { previous_response_id: "resp_example" });
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent[0])).toContain(summary);
  expect(JSON.stringify(sent[1])).toContain(checkpoint.encrypted_content);
  expect(JSON.stringify(sent[1])).not.toContain(summary);
});

test("a failed native compaction never registers an item from an early event", async () => {
  intercept(() => stream(frame("response.output_item.done", { item: checkpoint })
    + frame("response.failed", { response: { status: "failed", error: { code: "model_not_found", message: "model unavailable" } } })));
  await send("gpt-5.5", [later, { type: "compaction_trigger" }]);
  expect(readHandoff(key)).toBeUndefined();
});

test("no conversion for ambiguous rejection, a reasoning index or wrong compaction id", () => {
  const other = { ...checkpoint, id: "cmp_second", encrypted_content: "opaque-two" };
  const items = [{ type: "reasoning", encrypted_content: "opaque-reasoning" }, checkpoint, other];
  const invalid = { code: "invalid_encrypted_content" };
  expect(rejectedCheckpoint(items, incompatible)).toBeUndefined();
  expect(rejectedCheckpoint(items, { ...invalid, param: "input[0].encrypted_content" })).toBeUndefined();
  expect(rejectedCheckpoint(input, { ...invalid, message: "Compaction item cmp_unrelated is invalid" })).toBeUndefined();
  expect(rejectedCheckpoint(input, { ...invalid, message: "Invalid reasoning item" })).toBeUndefined();
  expect(rejectedCheckpoint(items, { ...invalid, param: "input.2.encrypted_content" })).toBe(other);
  expect(rejectedCheckpoint(items, { ...invalid, message: "Compaction cmp_first" })).toBe(checkpoint);
  expect(rejectedCheckpoint(input, { code: "model_not_found", message: "compaction_model_incompatible" })).toBeUndefined();
});

test("a generic refusal and a late stream error do not trigger handoffs", async () => {
  rememberHandoffSource(key, source);
  const sent = intercept(i => i === 1 ? Response.json({ error: { code: "model_not_found" } }, { status: 400 })
    : stream(frame("response.output_text.delta", { delta: "visible", output_index: 0, content_index: 0 })
      + frame("response.failed", { response: { status: "failed", error: incompatible } })));
  await send();
  await send();
  expect(sent).toHaveLength(2);
  expect(readHandoff(key)).toEqual({ source });
});

test("another caller cannot read a saved copy", async () => {
  seed();
  config.apiKeys!.push({ ...config.apiKeys![0]!, id: "second", key: "second-credential" });
  const other = resolveDataPlaneAdmissionSecret("second-credential", config)!;
  const handoff = createCompactionHandoff(compactionRequest({}), config, { admission: other })!;
  const prepared = await handoff.prepare(input, false);
  expect(JSON.stringify(prepared)).not.toContain(encodeCompactionSummary(summary));
  expect(JSON.stringify(prepared)).not.toContain(checkpoint.encrypted_content);
  expect(await handoff.prepare(input, true)).toBe(input);
});

test("config accepts true only, with malformed hand edits and omission staying off", () => {
  for (const value of [true, false, undefined, "true", 1]) {
    expect(configSchema.parse({ ...config, compactionHandoff: value }).compactionHandoff === true).toBe(value === true);
  }
});

test("an unqualified encrypted-content rejection does not buy another send", async () => {
  seed();
  const sent = intercept(() => Response.json({ error: { type: "invalid_request_error",
    code: "invalid_encrypted_content", message: "Invalid content." } }, { status: 400 }));
  await send();
  expect(sent).toHaveLength(1);
});

test("concurrent subagents share one authorized handoff and cancellation only detaches one reader", async () => {
  rememberHandoffSource(key, source);
  const first = new AbortController();
  const handoff = (signal?: AbortSignal) => createCompactionHandoff(compactionRequest({}, signal), config, {
    admission, sendBudget: createRequestExecutionBudget(),
  })!;
  let finish!: (response: Response) => void;
  const ready = Promise.withResolvers<void>();
  const sent = intercept(() => new Promise(resolve => { finish = resolve; ready.resolve(); }));
  const a = handoff(first.signal).prepare(input, false);
  const b = handoff().prepare(input, false);
  first.abort();
  expect(JSON.stringify(await a)).not.toContain(encodeCompactionSummary(summary));
  await ready.promise;
  expect(sent).toHaveLength(1);
  finish(stream(complete([answer(summary)])));
  expect(JSON.stringify(await b)).toContain(encodeCompactionSummary(summary));
  expect(readHandoff(key)?.text).toBe(summary);
  expect(sent).toHaveLength(1);
});

test("failed helper is attempted once per turn, never copied to disk, and can be retried next turn", async () => {
  rememberHandoffSource(key, source);
  const sent = intercept(() => stream(frame("response.output_text.delta", { delta: "partial" })));
  const sendBudget = createRequestExecutionBudget();
  for (const budget of [sendBudget, sendBudget, createRequestExecutionBudget()]) {
    await createCompactionHandoff(compactionRequest({}), config, { admission, sendBudget: budget })!.prepare(input, false);
  }
  expect(sent).toHaveLength(2);
  expect(readHandoff(key)).toEqual({ source });
});

test("usage debugging omits response body samples after readable substitution", async () => {
  seed();
  const prev = process.env.OPENCODEX_USAGE_DEBUG;
  try {
    process.env.OPENCODEX_USAGE_DEBUG = "1";
    const sent = intercept(() => stream(complete([answer("Turn complete")])));
    const log = { model: "", provider: "" };
    const req = compactionRequest({ model: "relay/model", stream: true, store: false, input });
    await (await handleResponses(req, config, log, { admission })).text();
    expect(JSON.stringify(sent)).toContain(summary);
    expect(log).not.toHaveProperty("usageDebugBodySample");
  } finally {
    if (prev === undefined) delete process.env.OPENCODEX_USAGE_DEBUG;
    else process.env.OPENCODEX_USAGE_DEBUG = prev;
  }
});

function enableAlternate() {
  config.accountPoolStrategy = "round-robin";
  config.autoSwitchThreshold = 0;
  config.codexAccounts![0]!.plan = "pro";
  config.codexAccounts!.push({ id: "pool-b", email: "b@example.test", isMain: false, chatgptAccountId: "pool_b", plan: "pro" });
  saveCodexAccountCredential("pool-b", {
    accessToken: "pool-b-token", refreshToken: "pool-b-refresh", chatgptAccountId: "pool_b", expiresAt: Date.now() + 3_600_000,
  });
  updateAccountQuota("pool-b", 10);
}

test("native account rotation recompacts the original once and records the alternate as issuer", async () => {
  enableAlternate();
  seed();
  const next = { type: "compaction", encrypted_content: "opaque-from-alternate" };
  const sent = intercept(i => i === 1 ? Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 })
    : stream(complete([next])));
  expect(await send("gpt-5.5", [...input, { type: "compaction_trigger" }])).toContain("response.completed");
  expect(sent).toHaveLength(2);
  for (const req of sent) {
    expect(JSON.stringify(req)).toContain(checkpoint.encrypted_content);
    expect(JSON.stringify(req)).not.toContain(summary);
  }
  expect(readHandoff(handoffKey(principal, next.encrypted_content))?.source.accountId).toBe("pool-b");
  expect(readHandoff(key)?.source).toEqual(source);
});

for (const native of [true, false]) test(`source quota leaves room for alternate and final destination, native=${native}`, async () => {
  enableAlternate();
  rememberHandoffSource(key, source);
  const sent = intercept(i => {
    if (native && i === 1) return Response.json({ error: incompatible }, { status: 400 });
    if (i === (native ? 2 : 1)) return Response.json({ error: { code: "usage_limit_reached" } }, { status: 429 });
    if (i === (native ? 3 : 2)) return stream(complete([answer(summary)]));
    return success();
  });
  const result = await send(native ? "openai/gpt-5.5" : "relay/model");
  expect(sent.map(item => item.model)).toEqual([...(native ? ["gpt-5.5"] : []), source.model, source.model, native ? "gpt-5.5" : "model"]);
  expect(result).toContain("response.completed");
  expect(JSON.stringify(sent.at(-1))).toContain(summary);
  expect(readHandoff(key)).toEqual({ source, text: summary });
});

for (const adapter of ["openai-responses", "openai-chat"] as const) test(`a helper does not consume the sole ${adapter} target attempt`, async () => {
  rememberHandoffSource(key, source);
  Object.assign(config.providers.relay!, { adapter, transientRetryOn5xx: { enabled: true, attempts: 1 } });
  const sent = intercept(i => {
    if (i === 1) return stream(complete([answer(summary)]));
    return adapter === "openai-responses" ? success() : Response.json({
      id: "chatcmpl_succeeded", model: "model",
      choices: [{ index: 0, message: { role: "assistant", content: "Target got it" }, finish_reason: "stop" }],
    });
  });
  const result = await send("relay/model", input, { stream: adapter === "openai-responses" });
  expect(sent.map(r => r.model)).toEqual([source.model, "model"]);
  expect(JSON.stringify(sent[1])).toContain(summary);
  expect(result).toContain(adapter === "openai-responses" ? "response.completed" : "Target got it");
});

test("long histories bound disk lookups and prefer the newest checkpoints", async () => {
  seed();
  const unknown = Array.from({ length: 100 }, (_, i) => ({ type: "compaction", encrypted_content: "unknown-" + i }));
  const sent = intercept();
  await send("relay/model", [checkpoint, ...unknown, later]);
  await send("relay/model", [...unknown, checkpoint, later]);
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent[0])).not.toContain(summary);
  expect(JSON.stringify(sent[1])).toContain(summary);
  expect(JSON.stringify(sent)).not.toContain(checkpoint.encrypted_content);
});

test("automatic compaction before switching models projects the checkpoint and preserves a long tail", async () => {
  seed();
  config.compactionRouting = { model: "opus/claude-opus-4-6", triggers: ["auto"] };
  const metadata = JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto" } });
  const tail = "start of retained work " + " word".repeat(700_000) + " end of retained work";
  const req = compactionRequest({
    model: "gpt-5.5", stream: false,
    input: [checkpoint, { type: "message", role: "user", content: tail }, { type: "compaction_trigger" }],
  }, undefined, { "x-codex-turn-metadata": metadata });
  const sent = intercept(() => opusAnswer("Replacement for the long conversation."));
  const response = await handleResponses(req, config, { model: "", provider: "" }, { admission });
  const result = await response.text();
  expect(sent.map(r => r.model)).toEqual(["claude-opus-4-6"]);
  const wire = JSON.stringify(sent[0]);
  expect(wire.split(summary)).toHaveLength(2);
  expect(wire.split(tail)).toHaveLength(2);
  expect(wire).not.toContain(checkpoint.encrypted_content);
  expect(result).toContain(encodeCompactionSummary("Replacement for the long conversation."));
});

test("provider error echoes stay out of the persisted request row", async () => {
  seed();
  const sent = intercept(() => Response.json({ error: { type: "invalid_request_error", message: summary } }, { status: 400 }));
  const log: RequestLogContext = { model: "", provider: "" };
  const req = compactionRequest({ model: "relay/model", stream: false, store: false, input });
  const result = await handleResponses(req, config, log, { admission });
  await result.text();
  expect(JSON.stringify(sent)).toContain(summary);
  const rows: unknown[] = [];
  addFinalRequestLog("fixture", Date.now(), log, result.status, undefined, row => rows.push(row));
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain(summary);
});

test("a cached handoff too large for a combo target reaches only the larger target", async () => {
  rememberHandoffSource(key, source);
  const large = "recorded work ".repeat(4_000);
  saveHandoffText(key, large);
  config.providers.relay!.modelContextWindows = { small: 4_096, large: 128_000 };
  config.combos = { handoff: { strategy: "failover", targets: [
    { provider: "relay", model: "small" }, { provider: "relay", model: "large" },
  ] } };
  const sent = intercept(() => stream(complete([answer("Done.")])));
  const result = await send("combo/handoff");
  expect(sent.map(r => r.model)).toEqual(["large"]);
  expect(JSON.stringify(sent[0])).toContain(large);
  expect(result).toContain("response.completed");
});

test("a newly generated handoff is checked against a direct target's input limit", async () => {
  rememberHandoffSource(key, source);
  config.providers.relay!.contextWindow = 4_096;
  const sent = intercept(() => stream(complete([answer("recorded work ".repeat(4_000))])));
  const req = compactionRequest({ model: "relay/small", stream: false, store: false, input });
  const response = await handleResponses(req, config, { model: "", provider: "" }, { admission });
  await response.text();
  expect(sent.map(r => r.model)).toEqual([source.model]);
  expect(response.status).toBe(413);
});

for (const reject of [false, true, "headerless"] as const) test(`portable summary routed to ChatGPT uses native input first, reject=${reject}`, async () => {
  seed();
  config.compactionRouting = { model: "gpt-5.5", triggers: ["auto"] };
  const metadata = JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto" } });
  const req = compactionRequest({
    model: "opus/claude-opus-4-6", stream: false, input: [...input, { type: "compaction_trigger" }],
  }, undefined, { "x-codex-turn-metadata": metadata });
  const refused = frame("response.failed", { response: { status: "failed", error: incompatible } });
  const sent = intercept(i => {
    if (i === 1 && reject) return reject === "headerless" ? new Response(new TextEncoder().encode(refused)) : stream(refused);
    return stream(complete([answer("Updated portable summary.")]));
  });
  const response = await handleResponses(req, config, { model: "", provider: "" }, { admission });
  const text = await response.text();
  expect(sent.map(r => r.model)).toEqual(reject ? ["gpt-5.5", "gpt-5.5"] : ["gpt-5.5"]);
  if (reject) expect(JSON.stringify(sent[1])).toContain(summary);
  expect(JSON.stringify(sent[0])).toContain(checkpoint.encrypted_content);
  expect(JSON.stringify(sent[0])).not.toContain(summary);
  expect(text).toContain(encodeCompactionSummary("Updated portable summary."));
});
