// `str.isspace()` characters. Unlike JS `trim()`, Python does not strip U+FEFF and does strip
// U+001C..U+001F and U+0085.
const WS = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

/** A regex class body matching exactly the characters of Python's `str.isspace()`. */
export const PY_WHITESPACE_CLASS: string = WS;

const STRIP_RE = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");

/** `str.strip()` with no argument. */
export function pyStrip(s: string): string {
  return s.replace(STRIP_RE, "");
}
