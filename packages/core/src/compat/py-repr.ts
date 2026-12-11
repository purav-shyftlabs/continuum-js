// Python `repr()` / `str()` for the value shapes shared between Python and JS.
import { pyIsoformat } from "./py-iso.js";
import { pyIsPrintable } from "./py-printable.js";

const hex = (cp: number, width: number): string => cp.toString(16).padStart(width, "0");

/** `repr(str)`: Python quote selection and escapes. */
export function pyReprStr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (ch === quote || ch === "\\") out += `\\${ch}`;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${hex(cp, 2)}`;
    else if (cp < 0x7f || pyIsPrintable(cp)) out += ch;
    else if (cp <= 0xff) out += `\\x${hex(cp, 2)}`;
    else if (cp <= 0xffff) out += `\\u${hex(cp, 4)}`;
    else out += `\\U${hex(cp, 8)}`;
  }
  return out + quote;
}

/** `repr(float)` / `str(float)`: shortest round-trip digits in Python's layout (`1e-05`, `1.0`). */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant = "", exp = "0"] = Math.abs(x).toExponential().split("e");
  const digits = mant.replace(".", "");
  const decpt = Number(exp) + 1; // value = 0.<digits> * 10**decpt
  const sign = x < 0 ? "-" : "";
  if (decpt > -4 && decpt <= 16) {
    if (decpt <= 0) return `${sign}0.${"0".repeat(-decpt)}${digits}`;
    if (decpt >= digits.length) return `${sign}${digits}${"0".repeat(decpt - digits.length)}.0`;
    return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  }
  const e = decpt - 1;
  const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${sign}${m}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
}

/** Python repr of a JS number: integral values are ints (JS cannot tell `1.0` from `1`). */
export function pyNumberRepr(x: number): string {
  return Number.isInteger(x) ? BigInt(x).toString() : pyFloatRepr(x);
}

// ES2025 JSON source-text access (Node 22+, Deno, Bun); missing from the TypeScript lib.
export const RAW_JSON: {
  rawJSON?: (text: string) => object;
  isRawJSON?: (value: unknown) => boolean;
} = JSON as never;

/** True for a `JSON.rawJSON` value, as `pyJsonLoads` returns for integers beyond 2**53. */
export function isRawJson(v: unknown): v is { readonly rawJSON: string } {
  return RAW_JSON.isRawJSON?.(v) ?? false;
}

/** True for `{}`-literal style objects (Python dicts). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || isRawJson(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function reprInner(v: unknown, seen: Set<object>): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") return pyNumberRepr(v);
  if (typeof v === "bigint") return v.toString();
  if (isRawJson(v)) return v.rawJSON;
  if (typeof v === "string") return pyReprStr(v);
  if (Array.isArray(v) || isPlainObject(v)) {
    if (seen.has(v)) return Array.isArray(v) ? "[...]" : "{...}";
    seen.add(v);
    const body = Array.isArray(v)
      ? v.map((x) => reprInner(x, seen)).join(", ")
      : Object.entries(v)
          .map(([k, x]) => `${pyReprStr(k)}: ${reprInner(x, seen)}`)
          .join(", ");
    seen.delete(v);
    return Array.isArray(v) ? `[${body}]` : `{${body}}`;
  }
  if (v instanceof Error) return `${v.name}(${pyReprStr(v.message)})`;
  return String(v);
}

/** `repr(v)` for None/bool/int/float/str/list/dict values. */
export function pyRepr(v: unknown): string {
  return reprInner(v, new Set());
}

/** `str(v)`: strings and errors render their text, dates as `str(datetime)`, everything else its repr. */
export function pyStr(v: unknown): string {
  if (typeof v === "string") return v;
  // str(datetime) is isoformat with a space separator.
  if (v instanceof Date) return pyIsoformat(v.getTime() * 1000).replace("T", " ");
  if (v instanceof Error) {
    // Python str(exc) is the message; classes that override __str__ override toString here.
    return v.toString !== Error.prototype.toString ? v.toString() : v.message;
  }
  return pyRepr(v);
}
