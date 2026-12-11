// Python `format(value, spec)` for the format-spec subset BaseAgent templates use (spec 01 §4.4):
// [[fill]align][sign][0][width][.precision][type], types s d e E f F g G % (and none).
// Python raises on a spec it cannot apply; so does this. Specs Python accepts but this subset does
// not ('#', 'z', ',', '_', x o b c n) throw too, so the caller keeps the unrendered instructions.
import { pyFixed, pyFloatRepr, pyStr } from "@shyftlabs/continuum-core";
import { pyError } from "./py-compat.js";

interface Spec {
  fill: string | null;
  align: string | null;
  sign: string;
  zero: boolean;
  width: number;
  precision: number | null;
  type: string;
}

const ALIGN = "<>=^";
const SPEC_RE = /^([+\- ]?)(0?)(\d*)(?:\.(\d*))?(.?)$/su;

function parseSpec(spec: string, kind: string): Spec {
  const cps = [...spec];
  let fill: string | null = null;
  let align: string | null = null;
  let i = 0;
  if (cps.length >= 2 && ALIGN.includes(cps[1] as string)) {
    fill = cps[0] as string;
    align = cps[1] as string;
    i = 2;
  } else if (cps.length >= 1 && ALIGN.includes(cps[0] as string)) {
    align = cps[0] as string;
    i = 1;
  }
  const m = SPEC_RE.exec(cps.slice(i).join(""));
  if (!m)
    throw pyError("ValueError", `Invalid format specifier '${spec}' for object of type '${kind}'`);
  const [, sign = "", zero = "", width = "", precision, type = ""] = m;
  if (precision === "") throw pyError("ValueError", "Format specifier missing precision");
  return {
    fill,
    align,
    sign,
    zero: zero === "0",
    width: width ? Number(width) : 0,
    precision: precision === undefined ? null : Number(precision),
    type,
  };
}

function pad(body: string, s: Spec, defaultAlign: string, signPart = ""): string {
  const fill = s.fill ?? (s.zero ? "0" : " ");
  const align = s.align ?? (s.zero && defaultAlign === ">" ? "=" : defaultAlign);
  const len = [...signPart].length + [...body].length;
  const n = Math.max(0, s.width - len);
  if (align === "=") return signPart + fill.repeat(n) + body;
  const text = signPart + body;
  if (align === "<") return text + fill.repeat(n);
  if (align === ">") return fill.repeat(n) + text;
  const left = Math.floor(n / 2);
  return fill.repeat(left) + text + fill.repeat(n - left);
}

function formatStr(value: string, spec: string): string {
  const s = parseSpec(spec, "str");
  if (s.type !== "" && s.type !== "s") {
    throw pyError("ValueError", `Unknown format code '${s.type}' for object of type 'str'`);
  }
  if (s.sign) throw pyError("ValueError", "Sign not allowed in string format specifier");
  if (s.align === "=") {
    throw pyError("ValueError", "'=' alignment not allowed in string format specifier");
  }
  const body = s.precision === null ? value : [...value].slice(0, s.precision).join("");
  return pad(body, s, "<");
}

/** Exact decimal digits of a finite a > 0: a = digits * 10**exp. */
function exactDecimal(a: number): { digits: string; exp: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, a);
  const bits = view.getBigUint64(0);
  const biased = Number((bits >> 52n) & 0x7ffn);
  let mant = bits & 0xfffffffffffffn;
  if (biased !== 0) mant |= 1n << 52n;
  const e2 = (biased === 0 ? 1 : biased) - 1075;
  if (e2 >= 0) return { digits: (mant << BigInt(e2)).toString(), exp: 0 };
  return { digits: (mant * 5n ** BigInt(-e2)).toString(), exp: e2 };
}

/** `p` significant digits of a >= 0, rounded half-even, and the decimal exponent of the first. */
function sigDigits(a: number, p: number): { sig: string; e: number } {
  if (a === 0) return { sig: "0".repeat(p), e: 0 };
  const { digits, exp } = exactDecimal(a);
  let e = digits.length - 1 + exp;
  if (digits.length <= p) return { sig: digits.padEnd(p, "0"), e };
  let kept = BigInt(digits.slice(0, p));
  const cut = digits.charCodeAt(p) - 48;
  const restNonZero = /[1-9]/.test(digits.slice(p + 1));
  if (cut > 5 || (cut === 5 && (restNonZero || kept % 2n === 1n))) kept += 1n;
  let sig = kept.toString();
  if (sig.length > p) {
    sig = sig.slice(0, p);
    e += 1;
  }
  return { sig, e };
}

function sci(sig: string, e: number, upper: boolean): string {
  const mant = sig.length > 1 ? `${sig[0]}.${sig.slice(1)}` : sig;
  const ex = `${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
  return `${mant}${upper ? "E" : "e"}${ex}`;
}

function fixedFromSig(sig: string, e: number): string {
  if (e < 0) return `0.${"0".repeat(-e - 1)}${sig}`;
  if (e + 1 >= sig.length) return sig + "0".repeat(e + 1 - sig.length);
  return `${sig.slice(0, e + 1)}.${sig.slice(e + 1)}`;
}

const stripZeros = (s: string): string => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);

/** Python's general format ('g', or no type with a precision when `dot0`). */
function general(a: number, precision: number, upper: boolean, dot0: boolean): string {
  const p = precision === 0 ? 1 : precision;
  const { sig, e } = sigDigits(a, p);
  if (e < -4 || e >= (dot0 ? p - 1 : p)) return sci(sig.replace(/(?<=.)0+$/, ""), e, upper);
  const fixed = stripZeros(fixedFromSig(sig, e));
  return dot0 && !fixed.includes(".") ? `${fixed}.0` : fixed;
}

function floatBody(a: number, s: Spec, isInt: boolean): string {
  const upper = s.type === "E" || s.type === "F" || s.type === "G";
  if (!Number.isFinite(a)) {
    const t = Number.isNaN(a) ? "nan" : "inf";
    return upper ? t.toUpperCase() : t;
  }
  switch (s.type) {
    case "":
      if (isInt) return BigInt(a).toString();
      return s.precision === null ? pyFloatRepr(a) : general(a, s.precision, false, true);
    case "d":
      return BigInt(a).toString();
    case "f":
    case "F":
      return pyFixed(a, s.precision ?? 6);
    case "%":
      return `${pyFixed(a * 100, s.precision ?? 6)}%`;
    case "e":
    case "E": {
      const { sig, e } = sigDigits(a, (s.precision ?? 6) + 1);
      return sci(sig, e, upper);
    }
    default:
      return general(a, s.precision ?? 6, upper, false);
  }
}

function formatNumber(x: number, spec: string): string {
  const isInt = Number.isInteger(x);
  const kind = isInt ? "int" : "float";
  const s = parseSpec(spec, kind);
  if (!"deEfFgG%".includes(s.type) || (s.type === "d" && !isInt)) {
    throw pyError("ValueError", `Unknown format code '${s.type}' for object of type '${kind}'`);
  }
  if (isInt && s.precision !== null && (s.type === "" || s.type === "d")) {
    throw pyError("ValueError", "Precision not allowed in integer format specifier");
  }
  const negative = x < 0 || Object.is(x, -0);
  const body = floatBody(Math.abs(x), s, isInt);
  const signPart =
    negative && !Number.isNaN(x) ? "-" : s.sign === "+" ? "+" : s.sign === " " ? " " : "";
  return pad(body, s, ">", signPart);
}

/** Python `format(value, spec)` (raises as Python does; see the module note for the subset). */
export function pyFormatValue(value: unknown, spec: string): string {
  if (spec === "") return pyStr(value);
  if (typeof value === "string") return formatStr(value, spec);
  if (typeof value === "boolean") return formatNumber(value ? 1 : 0, spec);
  if (typeof value === "number") return formatNumber(value, spec);
  const type = value === null || value === undefined ? "NoneType" : typeof value;
  throw pyError("TypeError", `unsupported format string passed to ${type}.__format__`);
}
