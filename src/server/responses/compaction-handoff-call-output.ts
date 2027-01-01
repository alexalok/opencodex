import { isPlainObject } from "../../adapters/openai-responses/internal";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import { recordCurrentPhysicalSendUsage } from "../../lib/request-execution-budget";
import { hasUpstreamReplayRefusal, replayRefusalProviderErrorVerdict } from "../../lib/upstream-retry";
import { OPAQUE_COMPACTION_NOTE } from "../../responses/compaction";
import { createSseInspector } from "../relay";
import { isValidHandoffText } from "./compaction-handoff-store";

const MAX_REPLY_BYTES = 2 * 1024 * 1024;

export type HandoffResult = { text?: string; quota?: boolean };

function isQuotaError(error: unknown): boolean {
  return isPlainObject(error) && [error.type, error.code].some(value =>
    value === "usage_limit_reached" || value === "usage_limit_exceeded" ||
    value === "insufficient_quota" || value === "rate_limit_exceeded");
}

function recordUsage(response: unknown): void {
  if (!isPlainObject(response) || !isPlainObject(response.usage)) return;
  const { input_tokens: inputTokens, output_tokens: outputTokens } = response.usage;
  if (typeof inputTokens === "number" && Number.isSafeInteger(inputTokens) && inputTokens >= 0
    && typeof outputTokens === "number" && Number.isSafeInteger(outputTokens) && outputTokens >= 0) {
    recordCurrentPhysicalSendUsage({ inputTokens, outputTokens });
  }
}

/** Accept one assistant answer. Reasoning items and annotations are never part of a handoff. */
function summary(response: unknown): string | undefined {
  if (!isPlainObject(response) || response.error != null || response.incomplete_details != null
    || (response.status !== undefined && response.status !== "completed") || !Array.isArray(response.output)) return;
  let answer: string | undefined;
  for (const item of response.output) {
    if (!isPlainObject(item)) return;
    if (item.type === "reasoning") continue;
    if (item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)
      || (item.status !== undefined && item.status !== "completed") || answer !== undefined) return;
    const parts: string[] = [];
    for (const part of item.content) {
      if (!isPlainObject(part) || part.type !== "output_text" || typeof part.text !== "string") return;
      parts.push(part.text);
    }
    answer = parts.join("").trim();
  }
  if (!answer || answer === OPAQUE_COMPACTION_NOTE || !isValidHandoffText(answer)) return;
  return answer;
}

/** Do not treat deltas, an early close or a bare [DONE] as a completed answer. */
function readStream(body: string, replayBlocked: boolean): HandoffResult {
  let invalid = false, outputStarted = false, quota = false;
  let terminal: string | undefined;
  let completed: unknown;
  const inspector = createSseInspector({
    onTerminal: status => { terminal = status; },
    onCompletedResponse: response => { completed = response; },
    onOpaquePayload: data => { if (data?.trim() !== "[DONE]" || !terminal) invalid = true; },
    onParsedPayload(payload) {
      if (terminal || !isPlainObject(payload) || typeof payload.type !== "string") { invalid = true; return; }
      const verdict = replayRefusalProviderErrorVerdict(payload);
      replayBlocked ||= verdict.explicitVeto || verdict.refusalCode !== undefined;
      const { type, response, item, part } = payload;
      if (type === "response.completed" || type === "response.failed" || type === "response.incomplete") recordUsage(response);
      if (type === "error" || type === "response.failed") {
        const error = isPlainObject(response) ? response.error : payload.error ?? payload;
        quota = !outputStarted && isQuotaError(error);
      }
      if (type.includes("refusal") || type.includes("_call") || (isPlainObject(part) && part.type === "refusal")) invalid = true;
      if (isPlainObject(item)) {
        if (item.type !== "message" && item.type !== "reasoning") invalid = true;
        if (Array.isArray(item.content) && item.content.some(part => isPlainObject(part) && part.type === "refusal")) invalid = true;
      }
      if (item || part || type.startsWith("response.output_")) outputStarted = true;
    },
  });
  try {
    inspector.feed(new TextEncoder().encode(body));
    inspector.finish();
  } finally { inspector.dispose(); }
  if (invalid) return {};
  return terminal === "completed" ? { text: summary(completed) } : { quota: quota && !replayBlocked };
}

/** Runs inside the sidecar dispatch, outside the routed turn's replay scope. A veto
 * (including a synthetic 429) supplies neither retry authority nor account evidence. */
export async function readHandoffResponse(response: Response, signal: AbortSignal): Promise<HandoffResult | undefined> {
  const replayBlocked = await hasUpstreamReplayRefusal(response, signal, { requireCompleteBody: true });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (replayBlocked) return;
    return { quota: response.status === 429 || response.status === 402 };
  }
  const result = await readBoundedResponseBody(response, {
    signal, maxBytes: MAX_REPLY_BYTES, totalTimeoutMs: 150_000, inactivityTimeoutMs: 150_000, fatalUtf8: true,
  });
  if (result.truncated || result.oversized || signal.aborted) return {};
  // This ChatGPT call always requests streaming. Like native passthrough, allow a
  // missing Content-Type, while still requiring a complete Responses SSE terminal.
  if (!response.headers.has("content-type") || hasResponseMediaType(response.headers, "text/event-stream")) {
    return readStream(result.text, replayBlocked);
  }
  if (!hasResponseMediaType(response.headers, "application/json")) return {};
  const parsed: unknown = JSON.parse(result.text);
  recordUsage(parsed);
  return isPlainObject(parsed) && parsed.status === "completed" ? { text: summary(parsed) } : {};
}
