import { afterEach, beforeEach, expect, test } from "bun:test";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/auth-api";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { OPAQUE_COMPACTION_NOTE, SUMMARY_PREFIX } from "../../src/responses/compaction";
import { encodeRetainedCompaction } from "../../src/responses/retained-compaction";
import type { RequestLogContext } from "../../src/server/request-log";
import { clearCompactHandoffRoutesForTests, handleResponsesCompact } from "../../src/server/responses/compact";
import { resolveDataPlaneAdmissionSecret, type DataPlaneAdmission } from "../../src/server/auth-cors";
import { handoffPrincipal } from "../../src/server/responses/compaction-handoff-principal";
import { handoffKey, readHandoff, rememberHandoffSource, saveHandoffText } from "../../src/server/responses/compaction-handoff-store";
import { installCompactionHttpMock, installCompactionRoutingAclFixture, twoAccountPoolConfig } from "../helpers/compaction-routing-fixtures";
import { useFixtureInferenceDns } from "../helpers/fixture-inference-dns";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

useFixtureInferenceDns(["api.openai.com", "chatgpt.com"]);
installCompactionRoutingAclFixture();

let admission: DataPlaneAdmission;
let principal: string;
const source = { accountId: "pool-a", model: "gpt-6-luna", providerName: "openai" };
const checkpoint = { type: "compaction", encrypted_content: "opaque-origin" };
const successor = { type: "compaction", encrypted_content: "opaque-successor" };
const user = { type: "message", role: "user", content: "Keep this later turn." };
const summary = "Private checkpoint for the next model.";
let key: string;
let successorKey: string;
const incompatible = { error: { type: "invalid_request_error", code: "compaction_model_incompatible" } };
const originalFetch = globalThis.fetch;
let home: TempHome;
let release: () => void;
let config: ReturnType<typeof twoAccountPoolConfig>;

function resetPool() {
  clearAccountQuota();
  clearThreadAccountMap();
  clearPoolRotationState();
  clearCodexUpstreamHealth();
  clearCompactHandoffRoutesForTests();
}

beforeEach(() => {
  home = createTempHome("ocx-compact-v1-handoff-");
  release = acquireOwnedSpendHome();
  resetPool();
  config = twoAccountPoolConfig();
  config.apiKeys = [{ id: "fixture", key: "fixture-key", name: "fixture", createdAt: "2026-01-01T00:00:00Z" }];
  config.compactionHandoff = true;
  admission = resolveDataPlaneAdmissionSecret("fixture-key", config)!;
  principal = handoffPrincipal(new Request("http://localhost/v1/responses"), config, { admission })!;
  key = handoffKey(principal, checkpoint.encrypted_content);
  successorKey = handoffKey(principal, successor.encrypted_content);
  config.accountPoolStrategy = "round-robin";
  config.autoSwitchThreshold = 0;
  for (const account of config.codexAccounts!) {
    account.plan = "pro";
    saveCodexAccountCredential(account.id, {
      accessToken: account.id + "-token", refreshToken: account.id + "-refresh",
      chatgptAccountId: account.chatgptAccountId!, expiresAt: Date.now() + 3_600_000,
    });
    updateAccountQuota(account.id, 10);
  }
});

afterEach(async () => {
  release();
  resetPool();
  globalThis.fetch = originalFetch;
  await home.removeAfterBackgroundWork();
});

function seed() {
  rememberHandoffSource(key, source);
  saveHandoffText(key, summary);
}

type Send = { authorization: string | null; input: unknown[] };
function intercept(answer: (call: Send, index: number) => Response) {
  const calls: Send[] = [];
  installCompactionHttpMock(config, (async (_url, init) => {
    const call = {
      authorization: new Headers(init?.headers).get("authorization"),
      input: JSON.parse(String(init?.body)).input as unknown[],
    };
    calls.push(call);
    return answer(call, calls.length);
  }) as typeof fetch);
  return calls;
}

function compact(model = "gpt-5.5", input: unknown[] = [checkpoint, user], sendBudget = createRequestExecutionBudget(),
  log: RequestLogContext = { model: "", provider: "" }) {
  const req = new Request("http://localhost/v1/responses/compact", {
    method: "POST", headers: { "content-type": "application/json", "thread-id": "compact-handoff" },
    body: JSON.stringify({ model, input }),
  });
  return handleResponsesCompact(req, config, log, undefined, admission, { sendBudget });
}

test("v1 stores only the source until rejection, then recovers privately within the same budget", async () => {
  const calls = intercept(({ input }, index) => {
    if (index === 1) return Response.json({ output: [checkpoint] });
    if (index === 2) return Response.json(incompatible, { status: 400 });
    if (index === 3) return Response.json({ status: "completed", output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: summary }] },
    ] });
    return Response.json({ output: [...input, successor] });
  });
  expect(await (await compact(source.model, [user])).json()).toEqual({ output: [checkpoint] });
  expect(readHandoff(key)).toEqual({ source });
  const budget = createRequestExecutionBudget();
  const log: RequestLogContext = { model: "", provider: "" };
  const debug = process.env.OPENCODEX_USAGE_DEBUG;
  try {
    process.env.OPENCODEX_USAGE_DEBUG = "1";
    const response = await compact("gpt-5.5", [checkpoint, user], budget, log);
    expect(await response.json()).toEqual({ output: [user, successor] });
    expect(log.usageDebugBodySample).toBeUndefined();
  } finally {
    if (debug === undefined) delete process.env.OPENCODEX_USAGE_DEBUG;
    else process.env.OPENCODEX_USAGE_DEBUG = debug;
  }
  expect(budget.used).toBe(3);
  expect(calls).toHaveLength(4);
  expect(calls[1]!.input).toEqual([checkpoint, user]);
  expect(calls[2]!.authorization).toBe("Bearer pool-a-token");
  expect(calls[2]!.input[0]).toEqual(checkpoint);
  expect(JSON.stringify(calls[2]!.input)).not.toContain(user.content);
  expect(JSON.stringify(calls[3]!.input)).toContain(summary);
  expect(readHandoff(key)).toEqual({ source, text: summary });
});

test("native v1 retries a rejected checkpoint on the serving alternate and captures only its successor", async () => {
  seed();
  const budget = createRequestExecutionBudget();
  const calls = intercept(({ input }, index) => {
    if (index === 1) return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });
    if (index === 2) return Response.json(incompatible, { status: 400 });
    return Response.json({ id: "cmp_new", output: [...input, successor] });
  });
  const response = await compact("gpt-5.5", [checkpoint, user], budget);
  expect(response.status).toBe(200);
  expect(calls.map(call => call.authorization)).toEqual(["Bearer pool-a-token", "Bearer pool-b-token", "Bearer pool-b-token"]);
  expect(budget.used).toBe(3);
  expect(calls[0]!.input).toEqual([checkpoint, user]);
  expect(calls[1]!.input).toEqual([checkpoint, user]);
  expect(calls[2]!.input).toEqual([
    { type: "message", role: "user", content: [{ type: "input_text", text: SUMMARY_PREFIX + "\n\n" + summary }] }, user,
  ]);
  expect(await response.json()).toEqual({ id: "cmp_new", output: [user, successor] });
  expect(readHandoff(successorKey)).toEqual({ source: { ...source, accountId: "pool-b", model: "gpt-5.5" } });
  expect(readHandoff(key)).toEqual({ source, text: summary });
});

test.each(["gateway", "openai-apikey"])("v1 %s uses a cached handoff without claiming ChatGPT provenance", async name => {
  seed();
  config.providers[name] = {
    adapter: "openai-responses", authMode: "key", apiKey: "gateway-fixture",
    baseUrl: name === "gateway" ? "https://gateway.example/v1" : "https://api.openai.com/v1",
    supportsNativeCompactEndpoint: name === "gateway", decodesNativeCompactionBlobs: true,
  };
  const calls = intercept(({ input }) => Response.json({ output: [...input, successor] }));
  const response = await compact(name + "/gpt-5.5");
  expect(response.status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.authorization).toBe("Bearer gateway-fixture");
  expect(calls[0]!.input).toHaveLength(2);
  expect(JSON.stringify(calls[0]!.input)).toContain(summary);
  expect(JSON.stringify(calls[0]!.input)).not.toContain(checkpoint.encrypted_content);
  expect(await response.json()).toEqual({ output: [user, successor] });
  expect(readHandoff(successorKey)).toBeUndefined();
});

test("even a gateway that supports native blobs gets the existing note for an unknown checkpoint", async () => {
  config.providers.gateway = {
    adapter: "openai-responses", authMode: "key", apiKey: "gateway-fixture",
    baseUrl: "https://gateway.example/v1", supportsNativeCompactEndpoint: true, decodesNativeCompactionBlobs: true,
  };
  const calls = intercept(() => Response.json({ output: [successor] }));
  const response = await compact("gateway/gpt-5.5");
  expect(await response.json()).toEqual({ output: [successor] });
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0]!.input)).toContain(OPAQUE_COMPACTION_NOTE);
  expect(JSON.stringify(calls[0]!.input)).not.toContain(checkpoint.encrypted_content);
});

test("an indexed rejection targets the actual wire item after retained checkpoint expansion", async () => {
  seed();
  const retained = { type: "compaction", encrypted_content: encodeRetainedCompaction("prior", ["context"]) };
  const duplicate = { ...user, content: SUMMARY_PREFIX + "\n\n" + summary };
  const calls = intercept(({ input }, index) => index === 1
    ? Response.json({ error: { code: "invalid_encrypted_content", param: "input[3].encrypted_content" } }, { status: 422 })
    : Response.json({ output: [...input, successor] }));
  const response = await compact("gpt-5.5", [retained, duplicate, checkpoint, user]);
  expect(response.status).toBe(200);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.input[3]).toEqual(checkpoint);
  expect(calls[1]!.input.slice(0, 3)).toEqual(calls[0]!.input.slice(0, 3));
  expect(JSON.stringify(calls[1]!.input[3])).toContain(summary);
  expect((await response.json()).output).toEqual([...calls[0]!.input.slice(0, 3), user, successor]);
});

test("v1 can compact with the existing note when the original cannot be recovered", async () => {
  const calls = intercept((_, index) => index === 1
    ? Response.json(incompatible, { status: 400 })
    : Response.json({ output: [user, successor] }));
  const response = await compact();
  expect(response.status).toBe(200);
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1]!.input)).toContain(OPAQUE_COMPACTION_NOTE);
  expect(JSON.stringify(calls[1]!.input)).not.toContain(checkpoint.encrypted_content);
  expect(await response.json()).toEqual({ output: [user, successor] });
});

test.each(["disabled", "veto", "other-error", "budget", "retry-fails"])("native v1 recovery is bounded (%s)", async mode => {
  seed();
  if (mode === "disabled") config.compactionHandoff = false;
  if (mode === "budget") config.providers.openai!.transientRetryOn5xx = { enabled: true, attempts: 1 };
  const error = mode === "other-error" ? { error: { code: "invalid_request_error" } } : incompatible;
  const calls = intercept(() => Response.json(error, {
    status: 400, headers: mode === "veto" ? { "x-should-retry": "false" } : undefined,
  }));
  const response = await compact();
  expect(response.status).toBe(400);
  expect(calls).toHaveLength(mode === "retry-fails" ? 2 : 1);
  expect(calls[0]!.input).toEqual([checkpoint, user]);
  expect(await response.json()).toEqual(error);
  expect(readHandoff(successorKey)).toBeUndefined();
});

test("a failed v1 payload never records a source", async () => {
  const calls = intercept(() => Response.json({ status: "failed", output: [successor] }));
  await (await compact()).body?.cancel();
  expect(calls).toHaveLength(1);
  expect(readHandoff(successorKey)).toBeUndefined();
});
