import { isCompactionItemType, OCX_COMPACTION_PREFIX } from "../../responses/compaction";
import { RETAINED_COMPACTION_PREFIX } from "../../responses/retained-compaction";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isNativeCheckpoint(value: unknown): value is Record<string, unknown> & { encrypted_content: string } {
  return isRecord(value) && isCompactionItemType(value.type)
    && typeof value.encrypted_content === "string" && !!value.encrypted_content
    && !value.encrypted_content.startsWith(OCX_COMPACTION_PREFIX)
    && !value.encrypted_content.startsWith(RETAINED_COMPACTION_PREFIX);
}

// Follow only known Responses error envelopes. Never infer an incompatibility from free text,
// a failure status alone, or an unrelated nested field in an upstream response.
function rejection(error: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 6) return;
  if (typeof error === "string") {
    try { return rejection(JSON.parse(error), depth + 1); } catch { return; }
  }
  if (!isRecord(error)) return;
  if (error.code === "compaction_model_incompatible" || error.code === "invalid_encrypted_content") return error;
  if (isRecord(error.response)) return rejection(error.response.error, depth + 1);
  if (error.error !== undefined) return rejection(error.error, depth + 1);
  if (isRecord(error.metadata)) return rejection(error.metadata.raw, depth + 1);
}

/** Select against the actual upstream input, whose indices can differ from client history. */
export function rejectedCheckpoint(input: unknown, error: unknown) {
  if (!Array.isArray(input)) return;
  const failure = rejection(error);
  if (!failure) return;
  const param = typeof failure.param === "string" ? failure.param : "";
  const index = /^input(?:\[(\d+)\]|\.(\d+))(?:\.|$)/.exec(param);
  if (index) {
    const item = input[Number(index[1] ?? index[2])];
    return isNativeCheckpoint(item) ? item : undefined;
  }
  const items = input.filter(isNativeCheckpoint);
  const message = typeof failure.message === "string" ? failure.message : "";
  const id = /\bcmp_[\w-]+/.exec(message)?.[0];
  if (id) return items.find(item => item.id === id);
  if (items.length !== 1 || /\breasoning\b|\brs_\w+/i.test(message + " " + param)) return;
  if (failure.code === "compaction_model_incompatible" || /\b(?:context_)?compaction\b/i.test(message + " " + param)) return items[0];
}
