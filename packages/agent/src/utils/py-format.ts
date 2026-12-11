// `template.format_map(_SafeFormatMap(vars))` (BaseAgent.resolve_system_prompt): Python's
// str.format parser, where a missing key renders as the literal "{key}" (spec 01 §4.4). Throws
// wherever Python raises, so the caller keeps the unrendered instructions as Python does.
import { isPlainObject, pyRepr, pyStr } from "@shyftlabs/continuum-core";
import { pyError } from "./py-compat.js";
import { pyFormatValue } from "./py-format-spec.js";

const DIGITS = /^\p{Nd}+$/u;

/** Python `ascii(repr(x))`: non-ASCII code points as \xNN, \uNNNN or \UNNNNNNNN. */
function pyAscii(v: unknown): string {
  let out = "";
  for (const ch of pyRepr(v)) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x80) out += ch;
    else if (cp < 0x100) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (cp < 0x10000) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else out += `\\U${cp.toString(16).padStart(8, "0")}`;
  }
  return out;
}

const typeName = (v: unknown): string =>
  v === null || v === undefined
    ? "NoneType"
    : typeof v === "string"
      ? "str"
      : Array.isArray(v)
        ? "list"
        : isPlainObject(v)
          ? "dict"
          : typeof v;

/** `obj.name` (getattr): only a non-method property of a class instance; Python raises otherwise. */
function getAttr(obj: unknown, name: string): unknown {
  if (typeof obj === "object" && obj !== null && !isPlainObject(obj) && !Array.isArray(obj)) {
    const v = (obj as Record<string, unknown>)[name];
    if (name in obj && typeof v !== "function") return v;
  }
  throw pyError("AttributeError", `'${typeName(obj)}' object has no attribute '${name}'`);
}

/** `obj[key]` with an int key when the text is all digits, as str.format does. */
function getItem(obj: unknown, key: string): unknown {
  // shortcut: non-ASCII decimal digits (an int index in Python) are refused; nobody indexes that way.
  if (DIGITS.test(key) && !/^[0-9]+$/.test(key)) throw pyError("ValueError", "unsupported index");
  const index = DIGITS.test(key) ? Number(key) : null;
  if (typeof obj === "string" || Array.isArray(obj)) {
    if (index === null) {
      throw pyError("TypeError", `${typeName(obj)} indices must be integers, not 'str'`);
    }
    const items = typeof obj === "string" ? [...obj] : obj;
    if (index >= items.length) throw pyError("IndexError", `${typeName(obj)} index out of range`);
    return items[index];
  }
  if (obj instanceof Map) {
    if (obj.has(index ?? key)) return obj.get(index ?? key);
  } else if (isPlainObject(obj) && Object.hasOwn(obj, key)) {
    return obj[key];
  }
  throw pyError("KeyError", pyRepr(index ?? key));
}

/** Resolve a field name: arg_name then any `.attr` / `[key]` accessors. */
function resolve(field: string, vars: Record<string, unknown>): unknown {
  const first = /^[^.[]*/u.exec(field)?.[0] ?? "";
  if (first === "" || DIGITS.test(first)) {
    throw pyError("ValueError", "Format string contains positional fields");
  }
  let value = Object.hasOwn(vars, first) ? vars[first] : `{${first}}`;
  let i = first.length;
  while (i < field.length) {
    const c = field[i];
    if (c === ".") {
      const name = /^[^.[]*/u.exec(field.slice(i + 1))?.[0] ?? "";
      if (!name) throw pyError("ValueError", "Empty attribute in format string");
      value = getAttr(value, name);
      i += 1 + name.length;
    } else if (c === "[") {
      const end = field.indexOf("]", i + 1);
      if (end < 0) throw pyError("ValueError", "Missing ']' in format string");
      const key = field.slice(i + 1, end);
      if (!key) throw pyError("ValueError", "Empty attribute in format string");
      value = getItem(value, key);
      i = end + 1;
      if (i < field.length && field[i] !== "." && field[i] !== "[") {
        throw pyError("ValueError", "Only '.' or '[' may follow ']' in format field specifier");
      }
    }
  }
  return value;
}

interface Field {
  name: string;
  conversion: string | null;
  spec: string;
  end: number;
}

/** CPython `parse_field` from just after a `{`: field name, `!conversion`, `:spec`, up to its `}`. */
function parseField(s: string, start: number): Field {
  let i = start;
  let c = "";
  while (i < s.length) {
    c = s[i++] as string;
    if (c === "{") throw pyError("ValueError", "unexpected '{' in field name");
    if (c === "[") {
      while (i < s.length && s[i] !== "]") i++;
      c = "[";
      continue;
    }
    if (c === "}" || c === ":" || c === "!") break;
  }
  const name = s.slice(start, i - 1);
  if (c !== "!" && c !== ":") {
    if (c !== "}") throw pyError("ValueError", "expected '}' before end of string");
    return { name, conversion: null, spec: "", end: i };
  }
  let conversion: string | null = null;
  if (c === "!") {
    if (i >= s.length) {
      throw pyError("ValueError", "end of string while looking for conversion specifier");
    }
    conversion = String.fromCodePoint(s.codePointAt(i) as number);
    i += conversion.length;
    if (i < s.length) {
      const next = s[i++];
      if (next === "}") return { name, conversion, spec: "", end: i };
      if (next !== ":") throw pyError("ValueError", "expected ':' after conversion specifier");
    }
  }
  const specStart = i;
  let depth = 1;
  while (i < s.length) {
    const ch = s[i++];
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0)
      return { name, conversion, spec: s.slice(specStart, i - 1), end: i };
  }
  throw pyError("ValueError", "unmatched '{' in format spec");
}

function render(s: string, vars: Record<string, unknown>, depth: number): string {
  if (depth <= 0) throw pyError("ValueError", "Max string recursion exceeded");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i] as string;
    if (c !== "{" && c !== "}") {
      out += c;
      i++;
      continue;
    }
    if (s[i + 1] === c) {
      out += c;
      i += 2;
      continue;
    }
    if (c === "}") throw pyError("ValueError", "Single '}' encountered in format string");
    if (i + 1 >= s.length) throw pyError("ValueError", "Single '{' encountered in format string");
    const f = parseField(s, i + 1);
    let value = resolve(f.name, vars);
    if (f.conversion === "s") value = pyStr(value);
    else if (f.conversion === "r") value = pyRepr(value);
    else if (f.conversion === "a") value = pyAscii(value);
    else if (f.conversion !== null) {
      throw pyError("ValueError", `Unknown conversion specifier ${f.conversion}`);
    }
    const spec = f.spec.includes("{") ? render(f.spec, vars, depth - 1) : f.spec;
    out += pyFormatValue(value, spec);
    i = f.end;
  }
  return out;
}

/**
 * Python `template.format_map(_SafeFormatMap(vars))`: `{key}` placeholders filled from `vars`, a
 * missing key left as the literal `"{key}"`. Throws where Python raises (positional `{}`/`{0}`,
 * stray braces, bad conversions or specs).
 */
export function pyFormatMap(template: string, vars: Record<string, unknown>): string {
  return render(template, vars, 2);
}
