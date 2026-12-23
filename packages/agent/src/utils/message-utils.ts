// Port of continuum/agent/utils/message_utils.py.
import { isPlainObject, pyStr } from "@shyftlabs/continuum-core";
import {
  contentPreview,
  contentText,
  hasContentParts,
  validateContentParts,
} from "@shyftlabs/continuum-llm";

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

// A bare part list: no entry is a message (has a role), and some entry is a part (has a type).
const isPartList = (input: unknown[]): boolean =>
  !input.some((p) => isPlainObject(p) && "role" in p) &&
  input.some((p) => isPlainObject(p) && "type" in p);

/**
 * TS-only: a bare list of content parts (`[{type: "text", ...}, {type: "image", ...}]`) becomes one
 * user message holding them; a string or a message list is returned unchanged. Throws
 * `InvalidContentPartError` for a malformed part list, and for a message whose content holds an
 * image/file part that is malformed or not on a user message (a list of text parts only is left
 * as Python leaves it).
 */
export function normalizeRunInput<T>(input: T): T | Record<string, unknown>[] {
  if (!Array.isArray(input)) return input;
  if (isPartList(input)) {
    validateContentParts(input);
    return [{ role: "user", content: input }];
  }
  for (const m of input) {
    if (isPlainObject(m) && hasContentParts(m.content)) {
      validateContentParts(m.content, typeof m.role === "string" ? m.role : "user");
    }
  }
  return input;
}

/**
 * Run input as text for logs, traces and memory search: a string as is, else Python `str()` of the
 * list with every content-part list shown as text: media as placeholders, or dropped when
 * `withMedia` is false (a memory search query). Never base64.
 */
export function runInputText(input: unknown, withMedia = true): string {
  if (typeof input === "string") return input;
  if (!Array.isArray(input) || !input.some((m) => isPlainObject(m) && Array.isArray(m.content))) {
    return pyStr(input);
  }
  return pyStr(
    input.map((m) =>
      isPlainObject(m) && Array.isArray(m.content)
        ? { ...m, content: (withMedia ? contentPreview : contentText)(m.content) }
        : m,
    ),
  );
}
