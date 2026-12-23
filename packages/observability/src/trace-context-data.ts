// truncate_data from continuum/observability/trace_context.py (spec 06 §3.2): the 10 KB cap that
// measures `json.dumps(data, default=str)` and returns that round trip, never the original.
import {
  isPlainObject,
  pyJsonDumps,
  pyLen,
  pyRepr,
  pySlice,
  pyStr,
  redactMedia,
  redactMediaString,
} from "@shyftlabs/continuum-core";

/** Maximum size for trace data (bytes). */
export const MAX_TRACE_DATA_SIZE: number = 10 * 1024;

// Stable fake addresses for `<X object at 0x...>` reprs.
const addresses = new WeakMap<object, number>();
let nextAddress = 0x7f0000001000;

/**
 * `str(obj)` for values `json.dumps` cannot encode: class instances render as Python's default
 * `<Name object at 0x...>` (or their own `toString`). shortcut: belongs in core `pyStr` (spec 06
 * §2 footer); move it there when core adopts it.
 */
function strDefault(v: unknown): string {
  if (typeof v === "function" || (typeof v === "object" && v !== null && !(v instanceof Date))) {
    if (v instanceof Error) return pyStr(v);
    const obj = v as object;
    if (typeof v === "object" && obj.toString !== Object.prototype.toString) return String(v);
    let addr = addresses.get(obj);
    if (addr === undefined) {
      addr = nextAddress;
      nextAddress += 0x30;
      addresses.set(obj, addr);
    }
    const hex = addr.toString(16);
    return typeof v === "function"
      ? `<function ${v.name || "<lambda>"} at 0x${hex}>`
      : `<${obj.constructor?.name ?? "object"} object at 0x${hex}>`;
  }
  return pyStr(v);
}

/** `json.loads` of `pyJsonDumps` output: also reads the `NaN` / `Infinity` literals. */
function pyJsonLoads(s: string): unknown {
  if (!/NaN|Infinity/.test(s)) return JSON.parse(s);
  const tag = `\u0000${crypto.randomUUID()}:`;
  const marked = s.replace(/"(?:[^"\\]|\\.)*"|-?Infinity|NaN/g, (m) =>
    m.startsWith('"') ? m : JSON.stringify(tag + m),
  );
  return JSON.parse(marked, (_k, v) =>
    typeof v === "string" && v.startsWith(tag) ? Number(v.slice(tag.length)) : v,
  );
}

// Cheap pre-check for redactMedia: a media block type, a data URL, or a long base64 run.
const MEDIA_HINT =
  /"type": "(?:image|file|image_url|document|input_audio)"|;base64,|[A-Za-z0-9+/]{256}/;

/**
 * Truncate data to fit within size limits for Langfuse. Returns what was measured (the
 * `json.dumps(default=str)` round trip), never the original, so no live object reaches telemetry.
 */
export function truncateData(data: unknown, maxSize: number = MAX_TRACE_DATA_SIZE): unknown {
  if (data == null) return data;
  try {
    let jsonStr = pyJsonDumps(data, { default: strDefault });
    // TS-only: base64 media (multimodal content parts) never reaches telemetry, only a placeholder.
    if (MEDIA_HINT.test(jsonStr)) {
      jsonStr = pyJsonDumps(redactMedia(pyJsonLoads(jsonStr)), { default: strDefault });
    }
    // ensure_ascii output is ASCII, so code units equal Python's code points here.
    if (jsonStr.length <= maxSize) return pyJsonLoads(jsonStr);
    return {
      _truncated: true,
      _original_size: jsonStr.length,
      preview: `${jsonStr.slice(0, Math.max(0, maxSize - 50))}...[TRUNCATED]`,
    };
  } catch (e) {
    // Python catches TypeError/ValueError; a circular reference is a RangeError in pyJsonDumps.
    if (!(e instanceof TypeError || e instanceof RangeError)) throw e;
    const strData = redactMediaString(pyStr(data));
    if (pyLen(strData) <= maxSize) return strData;
    return `${pySlice(strData, 0, Math.max(0, maxSize - 20))}...[TRUNCATED]`;
  }
}

/** Python `str(args)` of the positional-argument tuple. */
export function pyArgsStr(args: unknown[]): string {
  const live = (a: unknown) =>
    typeof a === "function" ||
    (typeof a === "object" && a !== null && !isPlainObject(a) && !Array.isArray(a));
  const items = args.map((a) => (live(a) ? strDefault(a) : pyRepr(a)));
  return `(${items.join(", ")}${items.length === 1 ? "," : ""})`;
}
