// One accessor for tool calls that arrive as models or as raw dicts. Python repeats
// `tc.function.name if hasattr(tc, "function") else tc.get("function", {}).get("name", "")`;
// in JS both shapes are objects with the same keys, so one helper covers both.

interface ToolCallLike {
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown } | null;
}

/** The tool call's function name (`""` when missing). */
export function tcName(tc: unknown): string {
  return ((tc as ToolCallLike | null)?.function?.name as string | undefined) ?? "";
}

/** The tool call's id (`""` when missing). */
export function tcId(tc: unknown): string {
  return ((tc as ToolCallLike | null)?.id as string | undefined) ?? "";
}

/** The tool call's JSON arguments string (`"{}"` when missing). */
export function tcArgs(tc: unknown): string {
  return ((tc as ToolCallLike | null)?.function?.arguments as string | undefined) ?? "{}";
}

/** Python `x.to_dict() if hasattr(x, "to_dict") else x`. */
export function tcToDict<T>(tc: T): T | Record<string, unknown> {
  const toDict = (tc as { toDict?: unknown } | null)?.toDict;
  return typeof toDict === "function" ? (toDict.call(tc) as Record<string, unknown>) : tc;
}
