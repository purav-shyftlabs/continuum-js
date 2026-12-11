// Python object behaviour IntelligentMemoryClient relies on: the errors a JSON value raises where
// the code assumes a dict or an iterable, `float()`, and set membership for list dedupe.
import { compareCodePoints, isPlainObject, pyRepr, pyStrip } from "@shyftlabs/continuum-core";

const pyError = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });

/** `type(v).__name__` for a JSON value (JS cannot tell `1.0` from `1`: integral numbers are `int`). */
export function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (Array.isArray(v)) return "list";
  return isPlainObject(v) ? "dict" : typeof v;
}

/** Python's `AttributeError` for `v.<attr>` on a value that lacks it. */
export const attributeError = (v: unknown, attr: string): Error =>
  pyError("AttributeError", `'${pyTypeName(v)}' object has no attribute '${attr}'`);

/** `iter(v)`: a list's items, a str's code points, a dict's keys; otherwise Python's TypeError. */
export function pyIter(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [...v];
  if (isPlainObject(v)) return Object.keys(v);
  throw pyError("TypeError", `'${pyTypeName(v)}' object is not iterable`);
}

/** `target.update(v)` for a dict or a falsy value (an empty str or list adds nothing). */
export function pyUpdate(target: Record<string, unknown>, v: unknown): Record<string, unknown> {
  if (isPlainObject(v)) return { ...target, ...v };
  pyIter(v); // None, 0 and False are not iterable
  return target;
}

/**
 * Hash key giving Python set membership: `True == 1` and `1.0 == 1`. A dict or list is unhashable
 * in Python (TypeError); TS keys it by its JSON text instead (spec 05 §3.10).
 */
export const setKey = (v: unknown): unknown =>
  typeof v === "boolean" ? Number(v) : v !== null && typeof v === "object" ? JSON.stringify(v) : v;

const D = "\\d(?:_?\\d)*";
const FLOAT_RE = new RegExp(
  `^[+-]?(?:(?:${D}(?:\\.(?:${D})?)?|\\.${D})(?:e[+-]?${D})?|inf|infinity|nan)$`,
  "i",
);

/** `float(v)`: a number or bool, or a str Python can parse; Python's errors otherwise. */
export function pyFloat(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return Number(v);
  if (typeof v === "string") {
    const s = pyStrip(v);
    if (!FLOAT_RE.test(s)) {
      throw pyError("ValueError", `could not convert string to float: ${pyRepr(v)}`);
    }
    const sign = s.startsWith("-") ? -1 : 1;
    const t = s.replace(/^[+-]/, "").replaceAll("_", "").toLowerCase();
    if (t.startsWith("inf")) return sign * Number.POSITIVE_INFINITY;
    return t === "nan" ? Number.NaN : sign * Number(t);
  }
  throw pyError(
    "TypeError",
    `float() argument must be a string or a real number, not '${pyTypeName(v)}'`,
  );
}

// Python `d.get(key, default)`: a present key wins even when its value is None.
export const get = (d: Record<string, unknown>, key: string, dflt: unknown): unknown =>
  Object.hasOwn(d, key) ? d[key] : dflt;

// Python `a > b` for the str keys max() compares; anything else raises TypeError as in Python.
export function pyGreater(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b) > 0;
  if (typeof a === "number" && typeof b === "number") return a > b;
  throw pyError(
    "TypeError",
    `'>' not supported between instances of '${pyTypeName(a)}' and '${pyTypeName(b)}'`,
  );
}
