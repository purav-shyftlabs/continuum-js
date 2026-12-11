// Python `json.dumps` with default separators (", " and ": ").
import { isPlainObject, isRawJson, pyFloatRepr, pyNumberRepr, RAW_JSON } from "./py-repr.js";

/** Options mirroring `json.dumps(obj, sort_keys=, ensure_ascii=, default=)`. */
export interface PyJsonDumpsOptions {
  sortKeys?: boolean;
  /** Escape every character outside printable ASCII (default true, as in Python). */
  ensureAscii?: boolean;
  /** Called for values JSON cannot encode; its result is encoded instead (e.g. `pyStr`). */
  default?: (value: unknown) => unknown;
  /** Pretty-print with this many spaces per level (Python `indent`; items end with "," then). */
  indent?: number;
}

const SHORT: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\b": "\\b",
  "\f": "\\f",
};

function encodeStr(s: string, ensureAscii: boolean): string {
  // Code units, not code points: Python escapes astral characters as surrogate pairs.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: json.dumps escapes C0 controls
  const re = ensureAscii ? /[^ -~]|["\\]/g : /[\x00-\x1f"\\]/g;
  return `"${s.replace(re, (c) => SHORT[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}

/** Python `str` ordering: by code point, not by UTF-16 code unit. */
export function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1;
    const d = (x.value.codePointAt(0) as number) - (y.value.codePointAt(0) as number);
    if (d !== 0) return d;
  }
}

/**
 * `json.dumps(value)` byte for byte, including `NaN`/`Infinity` and float repr. A `Map` encodes as a
 * dict in insertion order (string or integer keys), so integer-like keys keep Python's order.
 */
export function pyJsonDumps(value: unknown, options: PyJsonDumpsOptions = {}): string {
  const ensureAscii = options.ensureAscii ?? true;
  const seen = new Set<object>();
  const indent = options.indent;
  let depth = 0;
  // Python: `[a, b]` / `{k: v}`, or with indent one item per line and "," separators.
  const wrap = (open: string, items: string[], close: string): string => {
    if (indent === undefined || items.length === 0) return `${open}${items.join(", ")}${close}`;
    const pad = `\n${" ".repeat(indent * depth)}`;
    const inner = `\n${" ".repeat(indent * (depth + 1))}`;
    return `${open}${inner}${items.join(`,${inner}`)}${pad}${close}`;
  };
  const key = (k: unknown): string => {
    if (typeof k === "number" && Number.isInteger(k)) return pyNumberRepr(k);
    if (typeof k === "string") return k;
    throw new TypeError(`keys must be str, int, float, bool or None, not ${typeof k}`);
  };
  const enc = (v: unknown): string => {
    if (v === null || v === undefined) return "null";
    if (v === true) return "true";
    if (v === false) return "false";
    if (typeof v === "string") return encodeStr(v, ensureAscii);
    if (typeof v === "bigint") return v.toString();
    if (isRawJson(v)) return v.rawJSON;
    if (typeof v === "number") {
      if (Number.isNaN(v)) return "NaN";
      if (!Number.isFinite(v)) return v > 0 ? "Infinity" : "-Infinity";
      return Number.isInteger(v) ? pyNumberRepr(v) : pyFloatRepr(v);
    }
    if (Array.isArray(v) || isPlainObject(v) || v instanceof Map) {
      if (seen.has(v)) throw new RangeError("Circular reference detected");
      seen.add(v);
      depth += 1;
      let out: string;
      if (Array.isArray(v)) {
        const items = v.map(enc);
        depth -= 1;
        out = wrap("[", items, "]");
      } else {
        const entries: [string, unknown][] =
          v instanceof Map ? [...v].map(([k, x]) => [key(k), x]) : Object.entries(v);
        if (options.sortKeys) entries.sort(([a], [b]) => compareCodePoints(a, b));
        const items = entries.map(([k, x]) => `${encodeStr(k, ensureAscii)}: ${enc(x)}`);
        depth -= 1;
        out = wrap("{", items, "}");
      }
      seen.delete(v);
      return out;
    }
    if (options.default) return enc(options.default(v));
    const type = (v as object).constructor?.name ?? typeof v;
    throw new TypeError(`Object of type ${type} is not JSON serializable`);
  };
  return enc(value);
}

/** Options for {@link pyJsonLoads}. */
export interface PyJsonLoadsOptions {
  /**
   * Also keep integral floats (`1.0`, `1e16`) as `JSON.rawJSON` values in Python's float repr, so
   * `pyJsonDumps` writes them as Python would. Off by default: callers expecting plain numbers get them.
   */
  exactFloats?: boolean;
}

/**
 * `json.loads(text)`: `JSON.parse`, except integers JS numbers cannot hold exactly come back as
 * `JSON.rawJSON` values with their original digits, which `pyJsonDumps`, `pyRepr` and
 * `JSON.stringify` all write out unchanged (Python keeps big ints exact). Divergences kept (spec 05
 * section 3.2): integral floats read as ints (unless `exactFloats`), and integer-like dict keys
 * move first.
 */
export function pyJsonLoads(text: string, options: PyJsonLoadsOptions = {}): unknown {
  const raw = RAW_JSON.rawJSON;
  if (!raw) return JSON.parse(text);
  const exactFloats = options.exactFloats ?? false;
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (typeof value !== "number" || source === undefined) return value;
    if (/^-?\d+$/.test(source)) return Number.isSafeInteger(value) ? value : raw(source);
    return exactFloats && Number.isInteger(value) ? raw(pyFloatRepr(value)) : value;
  });
}
