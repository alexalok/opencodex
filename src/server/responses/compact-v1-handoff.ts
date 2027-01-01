import { compactionItemToText, extractCompactUserMessages, OCX_COMPACTION_PREFIX, OPAQUE_COMPACTION_NOTE } from "../../responses/compaction";
import { isNativeCheckpoint, isRecord } from "./compaction-handoff-rejection";

/**
 * Native v1 may retain user messages verbatim in its replacement history. A handoff
 * lowered to a user message belongs only to the outgoing request. Remove exact echoes,
 * preserving any copies of the same text the caller already had in history. Changes
 * the newly parsed upstream payload before either logging it or returning it to Codex.
 */
export function stripCompactHandoffEchoes(
  payload: unknown,
  original: unknown,
  prepared: unknown,
): boolean {
  if (!Array.isArray(original) || !Array.isArray(prepared) || !isRecord(payload) || !Array.isArray(payload.output)) return false;
  const hidden = new Map<string, number>();
  for (const [i, item] of prepared.entries()) {
    if (!isNativeCheckpoint(original[i]) || !isRecord(item)) continue;
    if (typeof item.encrypted_content === "string" && item.encrypted_content.startsWith(OCX_COMPACTION_PREFIX)) {
      hidden.set(compactionItemToText(item.encrypted_content), 0);
    } else if (extractCompactUserMessages([item])[0] === OPAQUE_COMPACTION_NOTE) {
      hidden.set(OPAQUE_COMPACTION_NOTE, 0);
    }
  }
  if (!hidden.size) return false;
  for (const text of extractCompactUserMessages(original)) {
    if (hidden.has(text)) hidden.set(text, hidden.get(text)! + 1);
  }
  const output = payload.output.filter(item => {
    const text = extractCompactUserMessages([item])[0];
    if (!text || !hidden.has(text)) return true;
    const remaining = hidden.get(text)!;
    if (!remaining) return false;
    hidden.set(text, remaining - 1);
    return true;
  });
  if (output.length === payload.output.length) return false;
  payload.output = output;
  return true;
}
