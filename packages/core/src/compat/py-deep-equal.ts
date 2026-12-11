// Python `==` on JSON-like values (dict / list / str / number / bool / None).
import { isPlainObject, isRawJson } from "./py-repr.js";

/** A number, a big int, or null for anything else; a raw value is an int when it has no `.`/`e`. */
function pyNumber(v: unknown): number | bigint | null {
  if (typeof v === "number" || typeof v === "bigint") return v;
  if (!isRawJson(v)) return null;
  return /^-?\d+$/.test(v.rawJSON) ? BigInt(v.rawJSON) : Number(v.rawJSON);
}

/**
 * Deep equality as Python compares decoded JSON: dicts ignore key order, lists keep it, `1 == 1.0`.
 * Divergence: Python's `True == 1` holds, JS `true !== 1` (kept: no shared value depends on it).
 */
export function pyDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b || (a == null && b == null)) return true;
  if (isRawJson(a) || isRawJson(b)) {
    // Exact numbers (big ints, integral floats): compared by value, as Python's int/float `==` is.
    const x = pyNumber(a);
    const y = pyNumber(b);
    // biome-ignore lint/suspicious/noDoubleEquals: bigint == number compares the exact values
    return x !== null && y !== null && x == y;
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => pyDeepEqual(x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && pyDeepEqual(a[k], b[k]))
    );
  }
  return false;
}
