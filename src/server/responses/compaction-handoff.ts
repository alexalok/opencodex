import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import type { CodexAuthContext } from "../../codex/auth-context";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { CHECKPOINT_CONTINUATION_NOTE, encodeCompactionSummary, OPAQUE_COMPACTION_NOTE } from "../../responses/compaction";
import { parseRequest } from "../../responses/parser";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import { suppressUsageDebugBody } from "../request-log";
import { handoffPrincipal } from "./compaction-handoff-principal";
import { generateCompactionHandoff, mayUseHandoffSource } from "./compaction-handoff-call";
import { isNativeCheckpoint, isRecord, rejectedCheckpoint } from "./compaction-handoff-rejection";
import { handoffKey, readHandoff, rememberHandoffSource, saveHandoffText, type HandoffSource } from "./compaction-handoff-store";
import type { HandleResponsesOptions, ResponsesRequestContext } from "./core-options";

export function handoffSourceAccountId(ctx: CodexAuthContext): string | undefined {
  return ctx.kind === "main" ? (ctx.mainQuotaDispatch ? MAIN_CODEX_ACCOUNT_ID : undefined) : ctx.accountId;
}

export interface CompactionHandoff {
  prepare(input: unknown, native: boolean): Promise<unknown>;
  recover(input: unknown, error: unknown): Promise<unknown[] | undefined>;
  capture(output: unknown, source: HandoffSource): void;
  project(input: unknown[]): unknown[];
}

type Flight = { controller: AbortController; readers: number; result: Promise<string | undefined> };
const pending = new Map<string, Flight>();
// A normal history has one active checkpoint. Bound synchronous work on malformed
// histories and favor the newest checkpoints if a provider supplies several.
const MAX_CHECKPOINT_LOOKUPS = 8;
// Combo hops, compact fallbacks and retries share one logical request's send budget.
const attempted = new WeakMap<object, Set<string>>();

async function joinFlight(
  key: string, signal: AbortSignal, generate: (signal: AbortSignal) => Promise<string | undefined>,
): Promise<string | undefined> {
  if (signal.aborted) return;
  let flight = pending.get(key);
  if (!flight) {
    const controller = new AbortController();
    const result = generate(controller.signal).then(text => {
      if (controller.signal.aborted || !text?.trim() || text.trim() === OPAQUE_COMPACTION_NOTE) return;
      saveHandoffText(key, text);
      return text;
    }).catch(() => undefined).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    flight = { controller, readers: 0, result };
    pending.set(key, flight);
  }
  const shared = flight;
  shared.readers++;
  return new Promise<string | undefined>(resolve => {
    const cancel = () => resolve(undefined);
    signal.addEventListener("abort", cancel, { once: true });
    shared.result.then(resolve).finally(() => signal.removeEventListener("abort", cancel));
  }).finally(() => {
    if (--shared.readers === 0 && pending.get(key) === shared) {
      pending.delete(key);
      shared.controller.abort();
    }
  });
}

export function createCompactionHandoff(
  req: Request, config: OcxConfig, options: HandleResponsesOptions, onReadable?: () => void,
): CompactionHandoff | undefined {
  if (config.compactionHandoff !== true || options.internalDecisionCall) return;
  // Resolve disk ownership lazily. Ordinary native replays have no cache work.
  let principal: string | undefined;
  const cacheKey = (blob: string) => {
    principal ??= handoffPrincipal(req, config, options);
    return principal ? handoffKey(principal, blob) : undefined;
  };
  const signal = options.abortSignal ?? req.signal;
  const replacements = new Map<string, string | null>();
  const owner = options.sendBudget ?? req;
  const replace = async (item: Record<string, unknown> & { encrypted_content: string }, allowRecoveryReserve = false) => {
    const blob = item.encrypted_content;
    if (replacements.has(blob) || signal.aborted) return;
    // Mark failure separately. An empty ocx1 would incorrectly add instructions to resume
    // from a decoded checkpoint even though no readable history is available.
    replacements.set(blob, null);
    const key = cacheKey(blob);
    if (!key) return;
    const record = readHandoff(key);
    if (!record || !mayUseHandoffSource({ config, options, source: record.source })) return;
    let text = record.text;
    if (!text) {
      const seen = attempted.get(owner) ?? new Set<string>();
      if (seen.has(key) && !pending.has(key)) return;
      seen.add(key);
      attempted.set(owner, seen);
      text = await joinFlight(key, signal, sharedSignal => generateCompactionHandoff({
        req, config, options, source: record.source, item, allowRecoveryReserve, signal: sharedSignal,
      }));
    }
    if (text && !signal.aborted) {
      onReadable?.();
      replacements.set(blob, encodeCompactionSummary(text));
    }
  };
  const project = (input: unknown[]) => {
    if (!replacements.size) return input;
    return input.map(item => {
      if (!isNativeCheckpoint(item)) return item;
      const content = replacements.get(item.encrypted_content);
      if (content === null) return { type: "message", role: "user", content: [{ type: "input_text", text: OPAQUE_COMPACTION_NOTE }] };
      return content === undefined ? item : { ...item, encrypted_content: content };
    });
  };
  return {
    project,
    async prepare(input, native) {
      if (!Array.isArray(input) || native || !input.some(isNativeCheckpoint)) return input;
      for (let i = input.length - 1; i >= 0 && !signal.aborted; i--) {
        const item = input[i];
        if (!isNativeCheckpoint(item)) continue;
        if (replacements.size < MAX_CHECKPOINT_LOOKUPS) await replace(item);
        else if (!replacements.has(item.encrypted_content)) replacements.set(item.encrypted_content, null);
      }
      return project(input);
    },
    async recover(input, error) {
      const item = rejectedCheckpoint(input, error);
      if (!item || !Array.isArray(input) || signal.aborted || replacements.has(item.encrypted_content)) return;
      await replace(item, true);
      if (!signal.aborted) return project(input);
    },
    capture(output, source) {
      if (!Array.isArray(output) || signal.aborted) return;
      let remaining = MAX_CHECKPOINT_LOOKUPS;
      for (let i = output.length - 1; i >= 0 && remaining > 0; i--) {
        const item = output[i];
        if (!isNativeCheckpoint(item)) continue;
        const key = cacheKey(item.encrypted_content);
        if (!key) return;
        rememberHandoffSource(key, source);
        remaining--;
      }
    },
  };
}

/** Reparse a wire-only copy so translated adapters get normal portable checkpoint framing.
 * Keep caller input, replay state, tools and instructions already assembled by routing.
 * Return true when the projected input needs a fresh admission check. */
export async function prepareResponsesHandoff(
  { req, config, options, logCtx }: ResponsesRequestContext, parsed: OcxParsedRequest, route: RouteResult,
): Promise<boolean> {
  const handoff = createCompactionHandoff(req, config, options, () => suppressUsageDebugBody(logCtx));
  if (!handoff) return false;
  // A routing override can require portable output even when the chosen summarizer
  // is ChatGPT itself. The output format does not change what that backend can read.
  const native = isCanonicalOpenAiForwardProvider(route.provider);
  // Keep closures out of adapters' structured clones.
  Object.defineProperty(parsed, "_compactionHandoff", { value: { native, ...handoff }, configurable: true });
  const raw = parsed._rawBody;
  if (native || !isRecord(raw) || !Array.isArray(raw.input)) return false;
  const input = await handoff.prepare(raw.input, false);
  if (input === raw.input) return false;
  const projected = parseRequest({ ...raw, model: parsed.modelId, input }, { replayCacheScope: parsed._reasoningReplayScope });
  parsed.context.messages = projected.context.messages;
  if (projected._summaryCheckpointNote) parsed._summaryCheckpointNote = true;
  if (projected.context.systemPrompt?.includes(CHECKPOINT_CONTINUATION_NOTE)
    && !parsed.context.systemPrompt?.includes(CHECKPOINT_CONTINUATION_NOTE)) {
    const prompt = parsed.context.systemPrompt ??= [];
    (parsed.context.proxySystemPrompt ??= []).push({ blockIndex: prompt.length, suffix: CHECKPOINT_CONTINUATION_NOTE });
    prompt.push(CHECKPOINT_CONTINUATION_NOTE);
  }
  return true;
}

/** A streamed item is provisional until the first successful terminal. Some backends omit
 * the completed item from the final response. Keep at most one candidate until then. */
export function nativeHandoffObserver(
  parsed: OcxParsedRequest, providerName: string, auth: () => CodexAuthContext,
) {
  const handoff = parsed._compactionHandoff;
  if (!handoff?.native) return;
  let candidate: unknown;
  let model = parsed.modelId;
  let done = false;
  return {
    inspect(payload: unknown) {
      if (done || !isRecord(payload)) return;
      if (payload.type === "response.output_item.done" && isNativeCheckpoint(payload.item)) candidate = payload.item;
      if (payload.type === "response.created" && isRecord(payload.response)
        && typeof payload.response.model === "string") model = payload.response.model;
    },
    complete(response: { output?: unknown; model?: unknown; status?: unknown }) {
      if (done || (response.status !== undefined && response.status !== "completed")) return;
      done = true;
      const accountId = handoffSourceAccountId(auth());
      if (!accountId) return;
      const output = Array.isArray(response.output) && response.output.some(isNativeCheckpoint)
        ? response.output : [candidate];
      handoff.capture(output, { accountId, providerName, model: typeof response.model === "string" ? response.model : model });
      candidate = undefined;
    },
  };
}
