// Python `==` on JSON-like values (dict / list / str / number / bool / None).
import { isPlainObject } from "./py-repr.js";

/**
 * Deep equality as Python compares decoded JSON: dicts ignore key order, lists keep it, `1 == 1.0`.
 * Divergence: Python's `True == 1` holds, JS `true !== 1` (kept: no shared value depends on it).
 */
export function pyDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b || (a == null && b == null)) return true;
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
