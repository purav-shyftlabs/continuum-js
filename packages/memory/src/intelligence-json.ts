// `IntelligentMemoryClient._extract_json` (continuum/memory/intelligence.py), ported line for line:
// a recovery parser for the JSON an LLM sends back, fenced, wrapped in prose or cut off.
// Indexes are UTF-16 code units where Python counts code points; every index lands on an ASCII
// bracket, comma or quote, so the slices are the same text.
import { pyRegExp, pyStrip } from "@shyftlabs/continuum-core";

/** Python's `json.JSONDecodeError`: `msg`, the document and the position, rendered as Python does. */
export class JsonDecodeError extends SyntaxError {
  /** The unformatted message. */
  readonly msg: string;
  /** The text that failed to parse. */
  readonly doc: string;
  /** Where parsing failed (always 0 here). */
  readonly pos: number;

  constructor(msg: string, doc: string, pos = 0) {
    super(`${msg}: line 1 column ${pos + 1} (char ${pos})`);
    this.name = "JSONDecodeError";
    this.msg = msg;
    this.doc = doc;
    this.pos = pos;
  }
}

const FENCE_OPEN = pyRegExp("^```(?:json)?\\s*", { ignoreCase: true });
const FENCE_CLOSE = pyRegExp("\\s*```$");
// Python's Unicode `\w` (str.isalnum() or "_").
const KEY_ARRAY = pyRegExp('"([\\p{L}\\p{N}_]+)"\\s*:\\s*\\[');

const NO_VALUE: unique symbol = Symbol("no value");
const loads = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return NO_VALUE;
  }
};

/** First balanced `open…close` span of `s` parsed; stops at the first span that fails to parse. */
function firstBalanced(s: string, open: string, close: string): unknown {
  let depth = 0;
  let start = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === open) {
      if (start === -1) start = i;
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0 && start !== -1) return loads(s.slice(start, i + 1));
    }
  }
  return NO_VALUE;
}

/** `{"key": [complete items]}` from an object cut inside its first array. */
function salvageArray(fragment: string): unknown {
  const m = KEY_ARRAY.exec(fragment);
  if (!m) return NO_VALUE;
  const arrPos = m.index + m[0].length - 1; // position of '['
  const items: unknown[] = [];
  let depth = 0;
  let itemStart = -1;
  for (let i = arrPos; i < fragment.length; i++) {
    const ch = fragment[i];
    if (ch === "{") {
      if (depth === 0) itemStart = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && itemStart !== -1) {
        const item = loads(fragment.slice(itemStart, i + 1));
        if (item !== NO_VALUE) items.push(item);
        itemStart = -1;
      }
    }
  }
  return items.length > 0 ? { [m[1] as string]: items } : NO_VALUE;
}

/** Cut at the last comma (or close an open string), then close the open brackets outside strings. */
function closeTruncated(fragment: string): unknown {
  const lastClean = fragment.lastIndexOf(",");
  let cut = fragment;
  if (lastClean > 0) cut = fragment.slice(0, lastClean);
  else if ((cut.split('"').length - 1) % 2 === 1) cut += '"';
  const closers: string[] = [];
  let inStr = false;
  let esc = false;
  for (const ch of cut) {
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "{") closers.push("}");
    else if (ch === "[") closers.push("]");
    else if ((ch === "}" || ch === "]") && closers.at(-1) === ch) closers.pop();
  }
  return loads(cut + closers.reverse().join(""));
}

/**
 * Extract and parse a JSON object or array from LLM response content.
 *
 * Handles markdown code fences, bare JSON, and truncated JSON (cut at the last complete key-value
 * pair for dicts). Python's `json.loads` also accepts `NaN`/`Infinity`; `JSON.parse` does not.
 * @throws JsonDecodeError when no valid JSON can be recovered.
 */
export function extractJson(content: string): unknown {
  let stripped = pyStrip(content).replace(FENCE_OPEN, "");
  stripped = pyStrip(stripped).replace(FENCE_CLOSE, "");

  const stages = [
    () => loads(stripped),
    () => firstBalanced(stripped, "{", "}"),
    () => {
      const at = stripped.indexOf("{");
      return at === -1 ? NO_VALUE : salvageArray(stripped.slice(at));
    },
    () => {
      const at = stripped.indexOf("{");
      return at === -1 ? NO_VALUE : closeTruncated(stripped.slice(at));
    },
    () => firstBalanced(stripped, "[", "]"),
  ];
  for (const stage of stages) {
    const value = stage();
    if (value !== NO_VALUE) return value;
  }
  throw new JsonDecodeError("No valid JSON found", content, 0);
}
