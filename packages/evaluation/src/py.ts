// Python object behaviour the evaluation module relies on for JSON values: dict.get, type names,
// truthiness and float().
import { isPlainObject, pyRepr, pyStrip } from "@shyftlabs/continuum-core";

/** An error carrying a Python exception class name. */
export const pyError = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });

/** `type(v).__name__` for a JSON value (integral numbers are `int`). */
export function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (Array.isArray(v)) return "list";
  return isPlainObject(v) ? "dict" : typeof v;
}

/** `d.get(key, default)` on a dict: a present key wins even when its value is None (null). */
export function pyGet(d: Record<string, unknown>, key: string, dflt: unknown): unknown {
  return Object.hasOwn(d, key) ? d[key] : dflt;
}

/** `d.get` on a value that must be a dict; anything else throws Python's `AttributeError` text. */
export function asDict(v: unknown): Record<string, unknown> {
  if (isPlainObject(v)) return v;
  throw new TypeError(`'${pyTypeName(v)}' object has no attribute 'get'`);
}

/** Python truthiness of a JSON value. */
export function pyTruthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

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

/** `uuid.uuid4().hex[:12]`. */
export const hex12 = (): string => globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/**
 * Python 3.12+ `sum()` of floats: Neumaier compensation, which can differ from a naive sum in the
 * last bit. (JS cannot tell `1.0` from `1`, so every value takes the float path.)
 */
export function pyFsum(values: number[]): number {
  let f = 0;
  let c = 0;
  for (const x of values) {
    const t = f + x;
    c += Math.abs(f) >= Math.abs(x) ? f - t + x : x - t + f;
    f = t;
  }
  return c && Number.isFinite(c) ? f + c : f;
}
