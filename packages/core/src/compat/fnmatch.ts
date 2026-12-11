// Port of CPython 3.13 `fnmatch.translate` / `fnmatchcase`, with POSIX semantics on every OS
// (case-sensitive, no normcase). Policy resources contain "/", and `*` must cross it, so this is
// not a glob library: it is a security boundary that must agree with Python exactly.

const STAR = Symbol("STAR");
/** One translated piece: the Python regex text and the equivalent JS (`u` + `s` flags) source. */
type Part = { py: string; js: string } | typeof STAR;

const PY_SPECIAL = new Set("()[]{}?*+-|^$\\.&~# \t\n\r\v\f");
const pyEscape = (c: string): string => (PY_SPECIAL.has(c) ? `\\${c}` : c);
const jsChar = (c: string): string => `\\u{${(c.codePointAt(0) as number).toString(16)}}`;
const jsChars = (s: string): string => Array.from(s, jsChar).join("");

/** Python's `os.path.normcase` raises TypeError on a non-str; JS callers without types must not fail open. */
function requireStr(value: unknown): string {
  if (typeof value === "string") return value;
  const name =
    value === null || value === undefined ? "NoneType" : (value.constructor?.name ?? typeof value);
  throw new TypeError(`expected str, bytes or os.PathLike object, not ${name}`);
}

function translateParts(pattern: string): Part[] {
  requireStr(pattern);
  const pat = Array.from(pattern); // Python indexes by code point
  const n = pat.length;
  const find = (ch: string, from: number, to: number): number => {
    for (let k = Math.max(from, 0); k < to; k++) if (pat[k] === ch) return k;
    return -1;
  };
  const sub = (a: number, b: number): string => pat.slice(a, b).join("");
  const res: Part[] = [];
  let i = 0;
  while (i < n) {
    const c = pat[i++] as string;
    if (c === "*") {
      if (res.at(-1) !== STAR) res.push(STAR);
    } else if (c === "?") {
      res.push({ py: ".", js: "." });
    } else if (c === "[") {
      let j = i;
      if (j < n && pat[j] === "!") j++;
      if (j < n && pat[j] === "]") j++;
      while (j < n && pat[j] !== "]") j++;
      if (j >= n) {
        res.push({ py: "\\[", js: jsChar("[") });
        continue;
      }
      let chunks: string[];
      let stuff = sub(i, j);
      if (!stuff.includes("-")) {
        chunks = [stuff];
        stuff = stuff.replaceAll("\\", "\\\\");
      } else {
        chunks = [];
        let k = pat[i] === "!" ? i + 2 : i + 1;
        for (;;) {
          k = find("-", k, j);
          if (k < 0) break;
          chunks.push(sub(i, k));
          i = k + 1;
          k = k + 3;
        }
        const chunk = sub(i, j);
        if (chunk) chunks.push(chunk);
        else chunks[chunks.length - 1] += "-";
        // Remove empty ranges -- invalid in RE.
        for (let m = chunks.length - 1; m > 0; m--) {
          const prev = Array.from(chunks[m - 1] as string);
          const cur = Array.from(chunks[m] as string);
          if (
            ((prev.at(-1) as string).codePointAt(0) as number) >
            ((cur[0] as string).codePointAt(0) as number)
          ) {
            chunks[m - 1] = prev.slice(0, -1).join("") + cur.slice(1).join("");
            chunks.splice(m, 1);
          }
        }
        stuff = chunks.map((s) => s.replaceAll("\\", "\\\\").replaceAll("-", "\\-")).join("-");
      }
      stuff = stuff.replace(/([&~|])/g, "\\$1");
      i = j + 1;
      if (!stuff) {
        res.push({ py: "(?!)", js: "(?!)" });
      } else if (stuff === "!") {
        res.push({ py: ".", js: "." });
      } else {
        let neg = "";
        if (stuff[0] === "!") {
          stuff = `^${stuff.slice(1)}`;
          neg = "^";
          chunks[0] = (chunks[0] as string).slice(1);
        } else if (stuff[0] === "^" || stuff[0] === "[") {
          stuff = `\\${stuff}`;
        }
        // Chunk boundaries are ranges; every character inside a chunk is literal.
        res.push({ py: `[${stuff}]`, js: `[${neg}${chunks.map(jsChars).join("-")}]` });
      }
    } else {
      res.push({ py: pyEscape(c), js: jsChar(c) });
    }
  }
  return res;
}

function join(parts: Part[]): { py: string; js: string } {
  let py = "";
  let js = "";
  let group = 0;
  let i = 0;
  const n = parts.length;
  while (i < n && parts[i] !== STAR) {
    const p = parts[i++] as Exclude<Part, typeof STAR>;
    py += p.py;
    js += p.js;
  }
  while (i < n) {
    i++; // STAR
    if (i === n) {
      py += ".*";
      js += ".*";
      break;
    }
    let fpy = "";
    let fjs = "";
    while (i < n && parts[i] !== STAR) {
      const p = parts[i++] as Exclude<Part, typeof STAR>;
      fpy += p.py;
      fjs += p.js;
    }
    if (i === n) {
      py += `.*${fpy}`;
      js += `.*${fjs}`;
    } else {
      // Python's atomic group (?>.*?X); a JS lookahead is atomic, so capture and backreference it.
      group++;
      py += `(?>.*?${fpy})`;
      js += `(?=(.*?${fjs}))\\${group}`;
    }
  }
  return { py: `(?s:${py})\\Z`, js: `^(?:${js})$` };
}

/** `fnmatch.translate(pattern)`: the Python regex source, byte-identical to CPython 3.13. */
export function fnmatchTranslate(pattern: string): string {
  return join(translateParts(pattern)).py;
}

const cache = new Map<string, RegExp>();

/** The compiled JS equivalent of `fnmatch.translate(pattern)`. */
export function fnmatchRegExp(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (!re) {
    if (cache.size >= 32768) cache.clear(); // Python's lru_cache(maxsize=32768)
    re = new RegExp(join(translateParts(pattern)).js, "su");
    cache.set(pattern, re);
  }
  return re;
}

/** `fnmatch.fnmatch(name, pattern)` on POSIX (== `fnmatchcase`): case-sensitive. */
export function fnmatch(name: string, pattern: string): boolean {
  requireStr(name); // Python normcases the name before the pattern
  return fnmatchRegExp(pattern).test(name);
}
