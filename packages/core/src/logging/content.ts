// log_content() / log_id(): log arguments that render redacted unless PromptContentFilter reveals them.
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { pyLen } from "../compat/py-len.js";
import { isPlainObject, pyRepr, pyReprStr, pyStr } from "../compat/py-repr.js";
import { settings } from "../config/settings.js";

/**
 * An argument the call site has declared to be user or model content. Renders as `<N chars>`, so a
 * handler without the filter fails closed; the filter unwraps it only when LOG_PROMPT_CONTENT=true.
 */
export class _Content {
  constructor(readonly value: unknown) {}

  toString(): string {
    return `<${pyLen(pyStr(this.value))} chars>`;
  }
}

/** Mark a log argument as content, so the filter can withhold it. Pass the whole value. */
export function logContent(value: unknown): _Content {
  return new _Content(value);
}

const ID_PREFIX = "id#";
const ID_CHARS = 16; // 64 bits

/**
 * A stable, opaque stand-in for an identifier: HMAC-SHA256 keyed by SESSION_ID_SECRET. Without a
 * secret it withholds outright (`<N chars>`), since an unkeyed hash of a guessable id is reversible.
 */
export function _pseudonym(value: unknown): string {
  const text = pyStr(value);
  const secret = settings.sessionIdSecret;
  if (!secret) return `<${pyLen(text)} chars>`;
  const digest = bytesToHex(hmac(sha256, utf8ToBytes(secret), utf8ToBytes(text)));
  return `${ID_PREFIX}${digest.slice(0, ID_CHARS)}`;
}

/** An argument the call site has declared to be an identifier; renders as its pseudonym. */
export class _Id {
  constructor(readonly value: unknown) {}

  toString(): string {
    // A mapping of identifiers is pseudonymised value by value, so a user inside a dict renders
    // the same as that user on its own.
    const v = this.value;
    if (v instanceof Map || isPlainObject(v)) {
      const entries = v instanceof Map ? [...v] : Object.entries(v);
      const inner = entries
        .map(([k, x]) => `${pyRepr(k)}: ${x == null ? "None" : pyReprStr(_pseudonym(x))}`)
        .join(", ");
      return `{${inner}}`;
    }
    return _pseudonym(v);
  }
}

/** Mark a log argument as an identifier, so the filter can pseudonymise it. null passes through. */
export function logId(value: unknown): _Id | null {
  return value == null ? null : new _Id(value);
}
