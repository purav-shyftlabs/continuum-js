// Port of continuum/agent/utils/message_utils.py.
import { isPlainObject, pyStr } from "@shyftlabs/continuum-core";

/**
 * Convert a message to dictionary format. A plain object is returned as the SAME reference
 * (callers rely on it); objects with `toDict()` / `modelDump()` are converted; anything else
 * becomes a user message with its Python `str()`.
 */
export function messageToDict(message: unknown): Record<string, unknown> {
  if (isPlainObject(message)) return message;
  const m = message as { toDict?: unknown; modelDump?: unknown } | null;
  if (typeof m?.toDict === "function") return m.toDict() as Record<string, unknown>;
  if (typeof m?.modelDump === "function") return m.modelDump() as Record<string, unknown>;
  return { role: "user", content: pyStr(message) };
}
