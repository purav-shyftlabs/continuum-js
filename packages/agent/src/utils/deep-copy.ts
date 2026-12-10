// Python `copy.deepcopy` for the values BaseAgent.clone copies: containers and class instances are
// copied recursively (prototype kept, shared and cyclic references preserved); functions, like
// Python's, are shared rather than copied.

/** A deep copy of `value` that keeps prototypes and leaves functions shared. */
export function pyDeepCopy<T>(value: T, memo: Map<object, unknown> = new Map()): T {
  if (typeof value !== "object" || value === null) return value;
  const seen = memo.get(value);
  if (seen !== undefined) return seen as T;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (value instanceof RegExp) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    memo.set(value, out);
    for (const v of value) out.push(pyDeepCopy(v, memo));
    return out as T;
  }
  if (value instanceof Set) {
    const out = new Set();
    memo.set(value, out);
    for (const v of value) out.add(pyDeepCopy(v, memo));
    return out as T;
  }
  if (value instanceof Map) {
    const out = new Map();
    memo.set(value, out);
    for (const [k, v] of value) out.set(pyDeepCopy(k, memo), pyDeepCopy(v, memo));
    return out as T;
  }
  const out = Object.create(Object.getPrototypeOf(value)) as Record<PropertyKey, unknown>;
  memo.set(value, out);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
    if ("value" in desc) desc.value = pyDeepCopy(desc.value, memo);
    Object.defineProperty(out, key, desc);
  }
  if (Object.isFrozen(value)) Object.freeze(out);
  return out as T;
}
