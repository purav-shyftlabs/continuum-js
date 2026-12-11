// Python `re` / `str` semantics the iterative orchestrators need (spec 02 §3.11, §4.7): the verdict
// regexes of loop.py / reflection.py / supervised.py, `str.splitlines()`, and compilePyRegex for the
// user-written `TerminationConfig.pattern` (Python regex syntax).
import { PY_WHITESPACE_CLASS as WS } from "@shyftlabs/continuum-core";
import { pyError } from "../utils/py-compat.js";

/** Python `\w` (str patterns): letters, numbers and underscore. */
const WORD = "\\p{L}\\p{N}_";
/** Python `\b` after a word: the next character is not a word character. */
export const WORD_END: string = `(?![${WORD}])`;

/** `^[\s>*_#`\-]+`: markdown / quote / bullet noise before a verdict word ("**PASS**", "> PASS"). */
export const LEADING_NOISE: RegExp = new RegExp(`^[${WS}>*_#\`\\-]+`, "u");

// "SCORE: 0.8" as models write it: any case, markdown emphasis or a bullet around the name, ":" or
// "=", words after the number. The field must be the word "score" ("Scoreboard: 3" is not).
// Decision (spec 02 §3.11): ASCII digits only; Python's float() would also take other digits.
const field = (name: string): string => `^[${WS}>*_#\`\\-]*${name}[${WS}*_\`]*[:=][${WS}*_\`]*`;
/** The supervisor reply's `SCORE: <number>` line (supervised.py `_SCORE_FIELD`). */
export const SCORE_FIELD: RegExp = new RegExp(`${field("score")}([0-9]*\\.?[0-9]+)`, "iu");
/** The supervisor reply's `FEEDBACK: <text>` line (supervised.py `_FEEDBACK_FIELD`). */
export const FEEDBACK_FIELD: RegExp = new RegExp(`${field("feedback")}(.+)$`, "iu");

/** Python `str.splitlines()`: every Unicode line boundary, no trailing empty line. */
export function pySplitlines(text: string): string[] {
  if (text === "") return [];
  // biome-ignore lint/suspicious/noControlCharactersInRegex: str.splitlines() breaks on \v, \f and \x1c-\x1e
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const PY_ONLY = /\(\?\(|\(\?>|(?<!\\)[*+?]\+|\{(?!\})\d*,?\d*\}\+/;
const ESCAPES: Record<string, [outside: string, inClass: string]> = {
  d: ["\\p{Nd}", "\\p{Nd}"],
  D: ["\\P{Nd}", "\\D"],
  w: [`[${WORD}]`, WORD],
  W: [`[^${WORD}]`, "\\W"],
  s: [`[${WS}]`, WS],
  S: [`[^${WS}]`, "\\S"],
  b: [`(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`, "\\x08"],
  B: [`(?:(?<=[${WORD}])(?=[${WORD}])|(?<![${WORD}])(?![${WORD}]))`, "\\B"],
  A: ["(?<![\\s\\S])", "A"],
  Z: ["$(?![\\s\\S])", "Z"],
};

/**
 * Python `re.compile(src)` as a JS RegExp (`u` mode): `(?P<n>` / `(?P=n)` named groups, leading
 * inline flags (`i`, `m`, `s`, `x`; `a`/`L`/`u` ignored), `\A` `\Z`, Python's Unicode `\d \w \s \b`
 * and `$` (end, or before a final newline). Conditional groups, atomic groups and possessive
 * quantifiers raise `ValueError` (documented divergence: Python 3.11+ accepts them).
 */
export function compilePyRegex(src: string): RegExp {
  if (PY_ONLY.test(src)) {
    throw pyError("ValueError", `pattern uses Python-only regex syntax: ${src}`);
  }
  let flags = "u";
  let rest = src;
  const lead = /^\(\?([aiLmsux]+)\)/.exec(rest);
  if (lead) {
    for (const f of lead[1] as string) if ("is".includes(f) && !flags.includes(f)) flags += f;
    rest = rest.slice(lead[0].length);
  }
  const verbose = lead?.[1]?.includes("x") ?? false;
  // Python's MULTILINE lines end only at \n (JS `m` also breaks at \r, U+2028, U+2029).
  const multiline = lead?.[1]?.includes("m") ?? false;
  let out = "";
  let inClass = false;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i] as string;
    if (c === "\\") {
      const n = rest[i + 1] ?? "";
      i++;
      const mapped = ESCAPES[n];
      if (mapped) out += mapped[inClass ? 1 : 0];
      // Python accepts any escaped punctuation; `u` mode only syntax characters (and `-` in a class).
      else if (/[\p{L}\p{N}]/u.test(n) || "^$\\.*+?()[]{}|/".includes(n) || (inClass && n === "-"))
        out += `\\${n}`;
      else out += `\\u{${(n.codePointAt(0) ?? 0).toString(16)}}`;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      out += c;
      continue;
    }
    if (verbose && /\s/.test(c)) continue;
    if (verbose && c === "#") {
      while (i < rest.length && rest[i] !== "\n") i++;
      continue;
    }
    if (c === "[") {
      inClass = true;
      out += c;
      if (rest[i + 1] === "^") out += rest[++i];
      if (rest[i + 1] === "]") out += `\\${rest[++i]}`; // a leading ] is literal in Python
      continue;
    }
    if (c === "$") {
      out += multiline ? "(?=\\n|(?![\\s\\S]))" : "(?=\\n?(?![\\s\\S]))";
      continue;
    }
    if (c === "^") {
      out += multiline ? "(?<![^\\n])" : "(?<![\\s\\S])";
      continue;
    }
    if (c === "{") {
      // A Python quantifier ({m}, {m,}, {m,n}, {,n}); any other `{` is a literal, as are `}` and `]`.
      const q = /^\{(\d*)(,\d*)?\}/.exec(rest.slice(i));
      if (q && q[0] !== "{}") {
        out += `{${q[1] || "0"}${q[2] ?? ""}}`;
        i += q[0].length - 1;
      } else out += "\\{";
      continue;
    }
    if (c === "}" || c === "]") {
      out += `\\${c}`;
      continue;
    }
    if (rest.startsWith("(?P<", i)) {
      out += "(?<";
      i += 3;
      continue;
    }
    const backref = /^\(\?P=(\w+)\)/.exec(rest.slice(i));
    if (backref) {
      out += `\\k<${backref[1]}>`;
      i += backref[0].length - 1;
      continue;
    }
    out += c;
  }
  try {
    return new RegExp(out, flags);
  } catch (e) {
    // Python raises re.error for a malformed pattern; the message is JS's.
    throw pyError("error", (e as Error).message);
  }
}
