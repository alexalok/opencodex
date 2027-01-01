import { afterEach, beforeEach, expect, test } from "bun:test";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/auth-api";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { codexQuotaScopeForModel, hasUnrecoveredCodexQuotaRefusal } from "../../src/codex/routing/health-store";
import { runInTurnReplayScope, turnReplayRefusal } from "../../src/lib/turn-replay-gate";
import { replayRefusalResponse } from "../../src/lib/upstream-retry";
import { createRequestExecutionBudget, turnReplayStateOf } from "../../src/lib/request-execution-budget";
import { createSpendReservationLedger, DEFAULT_SPEND_RESERVATION_POLICY } from "../../src/lib/spend-reservation-ledger";
import { createRequestSpendTracker } from "../../src/server/responses/request-spend";
import { generateCompactionHandoff, mayUseHandoffSource, type HandoffCall } from "../../src/server/responses/compaction-handoff-call";
import { compactionRequest, installCompactionRoutingAclFixture, twoAccountPoolConfig } from "../helpers/compaction-routing-fixtures";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

installCompactionRoutingAclFixture();

const originalFetch = globalThis.fetch;
const source = { accountId: "pool-a", providerName: "openai", model: "gpt-5.5" };
const checkpoint = { type: "compaction", id: "cmp_a", encrypted_content: "opaque-source" };
const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Prior work only." }] };
const completed = { type: "response.completed", response: {
  status: "completed", output: [{ type: "reasoning", summary: ["hidden"] }, message],
  usage: { input_tokens: 123, output_tokens: 17 },
} };
const sse = (...frames: unknown[]) => new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream; charset=utf-8" } });

let home: TempHome, release: () => void, args: HandoffCall, abort: AbortController;
let calls: { url: string; headers: Headers; body: string; redirect?: string }[];
let answer: (index: number) => Response;
function reset() {
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearPoolRotationState();
}

beforeEach(() => {
  home = createTempHome("ocx-handoff-call-");
  release = acquireOwnedSpendHome();
  reset();
  abort = new AbortController();
  const config = twoAccountPoolConfig();
  config.activeCodexAccountId = "pool-b";
  config.accountPoolStrategy = "round-robin";
  for (const account of config.codexAccounts!) {
    account.plan = "pro";
    saveCodexAccountCredential(account.id, {
      accessToken: account.id + "-token", refreshToken: account.id + "-refresh",
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: account.chatgptAccountId!,
    });
    updateAccountQuota(account.id, 10);
  }
  calls = [];
  answer = () => sse(completed);
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body), redirect: init?.redirect });
    return answer(calls.length);
  }) as typeof fetch;
  args = {
    config, source, item: { ...checkpoint, extra: "later conversation" }, signal: abort.signal,
    options: { sendBudget: createRequestExecutionBudget() },
    req: compactionRequest({ input: [checkpoint, "later conversation"] },
      abort.signal, { "thread-id": "client-thread", authorization: "Bearer caller", "chatgpt-account-id": "caller-account" }),
  };
});
afterEach(async () => {
  release();
  reset();
  globalThis.fetch = originalFetch;
  await home.removeAfterBackgroundWork();
});

test("uses the managed source alone and keeps client credentials, tool state and tail out of the send", async () => {
  expect(await generateCompactionHandoff(args)).toBe("Prior work only.");
  expect(calls).toHaveLength(1);
  const sent = calls[0]!;
  expect(sent.url).toBe("https://chatgpt.com/backend-api/codex/responses");
  expect(sent.redirect).toBe("error");
  expect(sent.headers.get("authorization")).toBe("Bearer pool-a-token");
  expect(sent.headers.get("chatgpt-account-id")).toBe("pool_acc_a");
  expect(sent.headers.has("thread-id")).toBe(false);
  expect(sent.body).not.toContain("later conversation");
  const body = JSON.parse(sent.body);
  expect(body).toMatchObject({ model: source.model, tools: [], stream: true, store: false });
  expect(body.input).toHaveLength(2);
  expect(body.input[0]).toEqual(checkpoint);
  expect(body.input[1].role).toBe("user");
  expect(args.options.sendBudget?.used).toBe(1);
  expect(args.item.extra).toBe("later conversation");
});

test("ChatGPT can stream a completed handoff without a Content-Type header or DONE marker", async () => {
  const frames = [
    { type: "response.created", response: { status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item: { type: "reasoning" } },
    { type: "response.output_item.done", output_index: 1, item: { ...message, phase: "final_answer" } },
    completed,
  ];
  const body = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
  answer = () => new Response(new TextEncoder().encode(body));
  expect(await generateCompactionHandoff(args)).toBe("Prior work only.");
  expect(calls).toHaveLength(1);
});

test("a current usage hold makes a cached handoff usable and selects an alternate for a fresh copy", async () => {
  updateAccountQuota("pool-a", 100, Date.now() + 3_600_000);
  expect(mayUseHandoffSource(args)).toBe(true);
  expect(await generateCompactionHandoff(args)).toBe("Prior work only.");
  expect(calls.map(call => call.headers.get("authorization"))).toEqual(["Bearer pool-b-token"]);
});

test("upstream quota permits exactly one normal alternate, also on a terminal SSE refusal", async () => {
  answer = index => index === 1 ? sse({ type: "response.failed", response: {
    status: "failed", error: { code: "usage_limit_reached" },
  } }) : sse(completed);
  expect(await generateCompactionHandoff(args)).toBe("Prior work only.");
  expect(calls.map(call => call.headers.get("authorization"))).toEqual(["Bearer pool-a-token", "Bearer pool-b-token"]);
  expect(args.options.sendBudget?.used).toBe(2);
});

for (const [name, refusal] of Object.entries({
  "HTTP retry header": () => new Response("limit", { status: 429, headers: { "x-should-retry": "false" } }),
  "HTTP refusal code": () => Response.json({ error: { code: "upstream_reset_replay_refused" } }, { status: 429 }),
  "HTTP nested veto": () => Response.json({ error: { details: [{ retryable: false }] } }, { status: 402 }),
  "HTTP unreadable error": () => new Response("x".repeat(1024 * 1024), { status: 429 }),
  "synthetic refusal": () => replayRefusalResponse(),
  "SSE header": () => {
    const response = sse({ type: "error", code: "usage_limit_exceeded" });
    response.headers.set("x-should-retry", "false");
    return response;
  },
  "SSE field": () => sse({ type: "error", code: "usage_limit_exceeded", retryable: false }),
  "SSE nested veto": () => sse({ type: "response.failed", response: {
    status: "failed", error: { code: "usage_limit_reached", cause: { retryable: false } },
  } }),
  "SSE nested refusal code": () => sse({ type: "error", error: {
    code: "insufficient_quota", details: [{ code: "upstream_response_refused" }],
  } }),
})) {
  test(name + " forbids helper replay without marking quota or blocking the routed request", async () => {
    answer = refusal;
    const budget = args.options.sendBudget = createRequestExecutionBudget();
    const replay = turnReplayStateOf(budget);
    const text = await runInTurnReplayScope(replay, () => generateCompactionHandoff(args));
    expect(text).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(hasUnrecoveredCodexQuotaRefusal(source.accountId, codexQuotaScopeForModel(source.model))).toBe(false);
    expect(turnReplayRefusal(replay)).toBeUndefined();
    const routed = budget.reserveDispatch({ sendClass: "initial", targetKey: "target" });
    expect(routed.allowed && routed.permit.use()).toBe(true);
  });
}

test("two exhausted accounts stop without a third send", async () => {
  answer = () => new Response("limit", { status: 429 });
  expect(await generateCompactionHandoff(args)).toBeUndefined();
  expect(calls).toHaveLength(2);
});

test("native rejection and source exhaustion still leave the fourth send for native repair", async () => {
  const budget = args.options.sendBudget = createRequestExecutionBudget();
  const initial = budget.reserveDispatch({ sendClass: "initial", targetKey: "native" });
  expect(initial.allowed && initial.permit.use()).toBe(true);
  args.allowRecoveryReserve = true;
  answer = index => index === 1 ? new Response("limit", { status: 429 }) : sse(completed);
  expect(await generateCompactionHandoff(args)).toBe("Prior work only.");
  expect(calls.map(call => call.headers.get("authorization"))).toEqual(["Bearer pool-a-token", "Bearer pool-b-token"]);
  expect(budget.used).toBe(3);
  expect(budget.reserveSpent).toBe(false);
  const repair = budget.reserveDispatch({ sendClass: "repair", targetKey: "native" });
  expect(repair.allowed && repair.permit.use()).toBe(true);
  expect(budget.used).toBe(4);
  expect(budget.reserveSpent).toBe(true);
});

test("configured retry total prevents spending the last base slot on a helper", async () => {
  args.options.sendBudget!.used = 2;
  args.allowRecoveryReserve = true;
  args.config.providers.openai!.transientRetryOn5xx = { enabled: true, attempts: 3 };
  expect(await generateCompactionHandoff(args)).toBeUndefined();
  expect(calls).toHaveLength(0);
});

test("the last request send stays available for the target even on quota", async () => {
  args.options.sendBudget!.used = 1;
  answer = () => new Response("limit", { status: 429 });
  expect(await generateCompactionHandoff(args)).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(args.options.sendBudget!.used).toBe(2);
});

for (const [name, disable] of Object.entries({
  "denied model": (a: HandoffCall) => { a.config.deniedModels = ["openai/" + source.model]; },
  "redirected model": (a: HandoffCall) => { a.config.blockedModelRedirects = { [source.model]: "replacement" }; },
  "revoked key": (a: HandoffCall) => { a.options.admission = { kind: "configured", keyId: "removed", source: "dedicated" }; },
  "key model scope": (a: HandoffCall) => {
    a.options.admission = { kind: "configured", keyId: "fixture", source: "dedicated" };
    a.config.apiKeys = [{ id: "fixture", name: "fixture", key: "fixture", createdAt: "2026-01-01", allowedModels: ["opus"] }];
  },
  "scope": (a: HandoffCall) => { a.options.admissionScope = { providers: ["anthropic"], models: [] }; },
  "excluded plan": (a: HandoffCall) => { a.config.codexPool = { excludedPlans: ["pro"] }; },
  "wrong destination": (a: HandoffCall) => { a.config.providers.openai!.baseUrl = "https://other.invalid"; },
  "direct mode": (a: HandoffCall) => { a.config.providers.openai!.codexAccountMode = "direct"; },
})) {
  test(name + " disables both cached access and source dispatch", async () => {
    disable(args);
    expect(mayUseHandoffSource(args)).toBe(false);
    expect(await generateCompactionHandoff(args)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
}

test("a hidden model remains usable unless denied", () => {
  args.config.disabledModels = [source.model];
  expect(mayUseHandoffSource(args)).toBe(true);
});

test("a paused source retains cached access but cannot dispatch or select a replacement", async () => {
  args.config.pausedCodexAccountIds = [source.accountId];
  expect(mayUseHandoffSource(args)).toBe(true);
  expect(await generateCompactionHandoff(args)).toBeUndefined();
  expect(calls).toHaveLength(0);
});

test("reported helper usage is settled against its own reservation, never the routed identity", async () => {
  const ledger = createSpendReservationLedger({ policy: {
    ...DEFAULT_SPEND_RESERVATION_POLICY, pool: { maxTokens: 2_000_000 }, canonicalProviderIds: ["openai", "anthropic"],
  } });
  const tracker = createRequestSpendTracker({ model: "opus", provider: "anthropic", accountLogLabel: "parent-account" },
    undefined, ledger);
  args.options.sendBudget = createRequestExecutionBudget(undefined, undefined, tracker);
  args.config.providers.openai!.defaultMaxOutputTokens = 8_192;
  expect(await generateCompactionHandoff(args)).toBe("Prior work only.");
  tracker.settle({ inputTokens: 5, outputTokens: 7 });
  expect(ledger.snapshot("pool", "openai")?.settled).toBe(140);
  expect(ledger.snapshot("pool", "anthropic")).toBeUndefined();
  expect(ledger.snapshot("identity", "parent-account")).toBeUndefined();
});

test("cancellation interrupts a stalled body without switching accounts", async () => {
  let cancelled = false;
  answer = () => new Response(new ReadableStream({
    start() { setTimeout(() => abort.abort(), 0); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } });
  expect(await generateCompactionHandoff(args)).toBeUndefined();
  expect(cancelled).toBe(true);
  expect(calls).toHaveLength(1);
});

test("unbounded or proxy-owned checkpoints never reach the source", async () => {
  for (const encrypted_content of ["ocx1:abc", "ocx2:abc", "x".repeat(5 * 1024 * 1024)]) {
    expect(await generateCompactionHandoff({ ...args, item: { ...checkpoint, encrypted_content } })).toBeUndefined();
  }
  expect(calls).toHaveLength(0);
});

for (const [name, response] of Object.entries({
  "explicitly non-SSE media type": () => new Response(`data: ${JSON.stringify(completed)}\n\n`, {
    headers: { "content-type": "text/plain" },
  }),
  "headerless JSON": () => new Response(new TextEncoder().encode(JSON.stringify(completed.response))),
  "headerless partial stream": () => new Response(new TextEncoder().encode(
    `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: message })}\n\n`)),
  partial: () => sse({ type: "response.output_text.delta", delta: "incomplete" }),
  refusal: () => sse({ type: "response.refusal.delta", delta: "No" }, completed),
  "message refusal": () => sse({ type: "response.output_item.done", item: {
    ...message, content: [{ type: "refusal", refusal: "No" }],
  } }, completed),
  incomplete: () => sse({ type: "response.incomplete", response: completed.response }),
  tool: () => sse({ type: "response.output_item.added", item: { type: "function_call" } }, completed),
  failure: () => new Response("unavailable", { status: 503 }),
  oversized: () => new Response("x".repeat(2 * 1024 * 1024 + 1)),
})) {
  test(name + " does not persist an answer or try another account", async () => {
    answer = response;
    expect(await generateCompactionHandoff(args)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
}
