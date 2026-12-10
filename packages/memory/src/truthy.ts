/** Python truthiness (spec 05 §4.11): null, undefined, false, 0, NaN, "", [] and {} are falsy. */
export function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object" && !(v instanceof Date)) {
    return Object.keys(v).length > 0;
  }
  return Boolean(v);
}
