// Python dict/enum semantics the agent wire types need on top of @shyftlabs/continuum-core compat
// (pyRepr, pyStr, pyRound, PyDateTime, pyJsonDumps live there).
import { pyRepr } from "@shyftlabs/continuum-core";

/** An `Error` whose `name` is a Python builtin exception class (`ValueError`, `KeyError`, ...). */
export function pyError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

/** Python `d.get(key, default)`: a present key wins even when its value is `None`. */
export function pyGet<T = unknown>(data: Record<string, unknown>, key: string, fallback: T): T {
  return (Object.hasOwn(data, key) ? data[key] : fallback) as T;
}

/** Python `d[key]`: throws `KeyError` with Python's message (`'key'`) when the key is missing. */
export function pyItem<T = unknown>(data: Record<string, unknown>, key: string): T {
  if (!Object.hasOwn(data, key)) throw pyError("KeyError", pyRepr(key));
  return data[key] as T;
}

/** Python `EnumClass(value)` for a `str, Enum`: the value, or `ValueError` as Python words it. */
export function pyEnum<E extends Record<string, string>>(
  enumObj: E,
  className: string,
  value: unknown,
): E[keyof E] {
  if (typeof value === "string" && Object.values(enumObj).includes(value)) {
    return value as E[keyof E];
  }
  throw pyError("ValueError", `${pyRepr(value)} is not a valid ${className}`);
}

/** Python `int(x or 0)` for the numeric values token counts carry (bools count as 0/1). */
export function pyIntOr0(x: unknown): number {
  return Math.trunc(Number(x || 0));
}

/** A dataclass field default: applies only when the argument is omitted (an explicit `None` stays). */
export function orDefault<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}
