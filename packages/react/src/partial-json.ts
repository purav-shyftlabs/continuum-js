// TS-only: a tolerant parser for a JSON document that is still streaming in. A recursive-descent
// parser that stops at the end of the text (or at the first character that is not JSON) and
// returns what it has: open strings as written so far, objects and arrays with their complete
// members. Members whose value has not started, or is an unfinished number or literal, are left out.

const INCOMPLETE: unique symbol = Symbol("incomplete");
type Parsed = unknown | typeof INCOMPLETE;

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
/** Nesting the recursive parser descends into; deeper text would overflow the stack on hostile input. */
const MAX_DEPTH = 512;

class Parser {
  i = 0;
  /** Whether the last `string()` call reached its closing quote. */
  closed = false;
  /** Open objects and arrays around the current position. */
  depth = 0;
  constructor(readonly s: string) {}

  ws(): void {
    while (this.i < this.s.length && " \t\n\r".includes(this.s[this.i] as string)) this.i++;
  }

  value(): Parsed {
    this.ws();
    const c = this.s[this.i];
    if (c === undefined) return INCOMPLETE;
    // Too deep: treated as unfinished, so the containers around it stay open (not complete).
    if ((c === "{" || c === "[") && this.depth >= MAX_DEPTH) return INCOMPLETE;
    if (c === "{") return this.object();
    if (c === "[") return this.array();
    if (c === '"') return this.string();
    if (c === "-" || (c >= "0" && c <= "9")) return this.number();
    for (const [word, v] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (this.s.startsWith(word, this.i)) {
        this.i += word.length;
        return v;
      }
    }
    return INCOMPLETE; // a partial literal, or not JSON
  }

  number(): Parsed {
    const m = NUMBER.exec(this.s.slice(this.i));
    if (!m) return INCOMPLETE;
    this.i += m[0].length;
    // "1." or "1e": the number is still being written, the digits so far are not it. Inside a
    // container a number at the end of the text may still grow ("1" of "12"): leave it out.
    const next = this.s[this.i];
    if (next === "." || next === "e" || next === "E") return INCOMPLETE;
    if (next === undefined && this.depth > 0) return INCOMPLETE;
    return Number(m[0]);
  }

  /** The string's text so far; an unfinished escape at the end is dropped. */
  string(): string {
    let out = "";
    this.i++; // opening quote
    while (this.i < this.s.length) {
      const c = this.s[this.i] as string;
      if (c === '"') {
        this.i++;
        this.closed = true;
        return out;
      }
      if (c === "\\") {
        const e = this.s[this.i + 1];
        if (e === undefined) break;
        if (e === "u") {
          const hex = this.s.slice(this.i + 2, this.i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          this.i += 6;
          continue;
        }
        const ch = ESCAPES[e];
        if (ch === undefined) break;
        out += ch;
        this.i += 2;
        continue;
      }
      out += c;
      this.i++;
    }
    this.i = this.s.length;
    this.closed = false;
    return out;
  }

  object(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    this.i++;
    this.depth++;
    for (;;) {
      this.ws();
      if (this.s[this.i] === "}") {
        this.i++;
        this.depth--;
        return out;
      }
      if (this.s[this.i] !== '"') break;
      const key = this.string();
      if (!this.closed) break;
      this.ws();
      if (this.s[this.i] !== ":") break;
      this.i++;
      const v = this.value();
      if (v === INCOMPLETE) break;
      // defineProperty: a "__proto__" key is an own property, as JSON.parse makes it.
      Object.defineProperty(out, key, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      this.ws();
      if (this.s[this.i] === ",") this.i++;
      else if (this.s[this.i] !== "}") break;
    }
    this.i = this.s.length;
    return out;
  }

  array(): unknown[] {
    const out: unknown[] = [];
    this.i++;
    this.depth++;
    for (;;) {
      this.ws();
      if (this.s[this.i] === "]") {
        this.i++;
        this.depth--;
        return out;
      }
      const v = this.value();
      if (v === INCOMPLETE) break;
      out.push(v);
      this.ws();
      if (this.s[this.i] === ",") this.i++;
      else if (this.s[this.i] !== "]") break;
    }
    this.i = this.s.length;
    return out;
  }
}

/** A JSON prefix's value so far, and whether it is a whole document. Internal to this package. */
export function parseJsonPrefix(text: string): { value: unknown; complete: boolean } {
  const p = new Parser(text);
  const v = p.value();
  if (v === INCOMPLETE) return { value: undefined, complete: false };
  // An open container leaves depth > 0; an open top-level string leaves `closed` false.
  return { value: v, complete: p.depth === 0 && (typeof v !== "string" || p.closed) };
}

/**
 * Parse a prefix of a JSON document into the value written so far. Never throws: returns
 * `undefined` when nothing usable has arrived yet (empty text, a lone `-`, a partial `tru`). For a
 * complete document the result equals `JSON.parse(text)`; text after the value is ignored.
 * Nesting deeper than 512 levels is cut off there (hostile input must not overflow the stack).
 */
export function parsePartialJson(text: string): unknown {
  return parseJsonPrefix(text).value;
}
