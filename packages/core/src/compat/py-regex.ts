// Compiles the simple Python `re` patterns this SDK uses into JS regexes with the same matches:
// `\s` becomes Python's whitespace set, and under `(?i)` the letter i also matches U+0130 and
// U+0131, which Python's IGNORECASE accepts and JS case folding does not. Classes and other
// escapes are passed through, so only use this for patterns without `i` inside a class.
import { PY_WHITESPACE_CLASS } from "./py-strip.js";

/** `re.compile(source)` (with `(?i)` when `ignoreCase`) as a `u`-mode JS RegExp. */
export function pyRegExp(
  source: string,
  options: { ignoreCase?: boolean; global?: boolean } = {},
): RegExp {
  let src = source.replace(/\\s/g, `[${PY_WHITESPACE_CLASS}]`);
  // shortcut: the i/I rewrite is not context-aware; upgrade to a real rewriter if such patterns appear.
  if (options.ignoreCase && /\(\?<|\\[pPu]|(?<!\\)\[[^\]]*[iI]/.test(source)) {
    throw new Error(`pyRegExp: ignoreCase does not support this pattern: ${source}`);
  }
  if (options.ignoreCase) src = src.replace(/[iI]/g, "[iI\\u0130\\u0131]");
  return new RegExp(src, `u${options.ignoreCase ? "i" : ""}${options.global ? "g" : ""}`);
}
