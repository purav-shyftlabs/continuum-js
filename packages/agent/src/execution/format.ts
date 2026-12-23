// Python formatting shared by the message builder and the handoff executor: truthiness, type
// names, and the FINAL PROMPT / TOOLS log blocks.
import { isPlainObject, pyStr, redactMedia } from "@shyftlabs/continuum-core";

type Dict = Record<string, unknown>;

/** Python truthiness: `None`, `False`, `0`, `""` and empty containers are false. */
export function pyTruthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Set || v instanceof Map) return v.size > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

/** Python `type(v).__name__` for JSON values. */
export function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (Array.isArray(v)) return "list";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  return isPlainObject(v) ? "dict" : ((v as object).constructor?.name ?? "object");
}

/** Python `d.get(key, default)` on a message-like object. */
const get = (m: unknown, key: string, fallback: unknown): unknown =>
  m !== null && typeof m === "object" && Object.hasOwn(m, key) ? (m as Dict)[key] : fallback;

/**
 * `"\n".join(f"[{m.get('role', '?')}] {str(m.get('content', ''))}" for m in messages)`. TS-only:
 * media in content-part lists shows as a placeholder, never as base64.
 */
export function formatMessages(messages: readonly unknown[]): string {
  return messages
    .map((m) => `[${pyStr(get(m, "role", "?"))}] ${pyStr(redactMedia(get(m, "content", "")))}`)
    .join("\n");
}

/** One `  - name: parameters` line per tool (the tool's name and schema, a system fact). */
export function formatTools(tools: readonly unknown[]): string {
  return tools
    .map((t) => {
      const fn = isPlainObject(t) ? get(t, "function", {}) : (t as { function?: unknown }).function;
      return `  - ${pyStr(get(fn, "name", "?"))}: ${pyStr(get(fn, "parameters", ""))}`;
    })
    .join("\n");
}
