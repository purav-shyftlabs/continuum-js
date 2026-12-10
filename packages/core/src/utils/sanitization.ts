// Port of continuum/utils/sanitization.py.
//
// Two unrelated jobs live here, with very different security value:
//
// `sanitizeUserInput` CLEANS -- it truncates, strips control characters and strips invisible
// unicode, and it runs by default. Removing the zero-width characters that hide an instruction
// between visible letters is real work.
//
// `detectInjectionPatterns` only DESCRIBES. It matches six literal patterns, its callers log the
// result and nothing reads it, and it is off by default. Treat it as telemetry on a trust
// boundary, never as a control: `AgentConfig.inputScanners` is what refuses.
import { pyLen, pySlice } from "../compat/py-len.js";
import { pyRegExp } from "../compat/py-regex.js";
import { pyReprStr } from "../compat/py-repr.js";
import { pyStrip } from "../compat/py-strip.js";

// Zero-width and invisible unicode characters used in prompt injection attacks.
// biome-ignore lint/suspicious/noMisleadingCharacterClass: matches each invisible code point on its own
const INVISIBLE_UNICODE_RE = /[​‌‍‎‏‪-‮⁠-⁤﻿­]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Python's control-character set
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** A compiled pattern with its original Python source (what callers log and compare). */
export interface PyPattern {
  readonly pattern: string;
  readonly regex: RegExp;
}

const pyPattern = (pattern: string): PyPattern => ({
  pattern,
  regex: pyRegExp(pattern.replace(/^\(\?i\)/, ""), { ignoreCase: pattern.startsWith("(?i)") }),
});

// Deliberately left as-is, and not extended (F11): the canonical examples from public
// writeups, not patterns derived from observed traffic. Blocking is AgentConfig.inputScanners.
/** The six advisory injection patterns, with their Python sources. */
export const INJECTION_PATTERNS: readonly PyPattern[] = [
  "(?i)ignore\\s+(all\\s+)?previous\\s+instructions",
  "(?i)you\\s+are\\s+now\\s+(a|an)\\s+",
  "(?i)system:\\s*",
  "(?i)<<\\s*SYS\\s*>>",
  "(?i)\\[INST\\]",
  "(?i)###\\s*(system|instruction|prompt)",
].map(pyPattern);

/** Detect potential prompt injection patterns. Returns list of matched patterns. */
export function detectInjectionPatterns(text: string): string[] {
  return INJECTION_PATTERNS.filter((p) => p.regex.test(text)).map((p) => p.pattern);
}

/** Options for {@link sanitizeUserInput}. */
export interface SanitizeUserInputOptions {
  maxLength?: number;
  stripControlChars?: boolean;
}

/** Sanitize user input for safe inclusion in prompts. */
export function sanitizeUserInput(text: string, options: SanitizeUserInputOptions = {}): string {
  if (!text) return text;
  if (typeof text !== "string") throw new TypeError("expected string or bytes-like object");
  const maxLength = options.maxLength ?? 50000;
  let out = pyLen(text) > maxLength ? pySlice(text, 0, maxLength) : text;
  if (options.stripControlChars ?? true) {
    out = out.replace(CONTROL_RE, "").replace(INVISIBLE_UNICODE_RE, "");
  }
  return out;
}

/** Sanitize a message dict's content field (only user messages). Returns a copy when changed. */
export function sanitizeMessageContent<M extends Record<string, unknown>>(message: M): M {
  if (message.role === "user" && message.content) {
    return { ...message, content: sanitizeUserInput(message.content as string) };
  }
  return message;
}

// Allowlist for user_id and conversation_id: alphanumeric, hyphen, underscore, dot, @, pipe.
// Colons are excluded: they are key delimiters in Redis session keys ("c:{cid}:u:{uid}").
// Pipe is allowed: Auth0-style JWT 'sub' claims look like "auth0|64abc...".
const ID_ALLOWED_RE = /[^a-zA-Z0-9\-_.@|]/u;
const ID_MAX_LENGTH = 128;

/**
 * Raised when a user_id or conversation_id is unsafe for use as a session/memory scope key.
 *
 * These IDs become Redis key fragments and memory bucket scopes. Malformed values are REJECTED
 * rather than silently coerced: coercion can collapse two distinct identities into one key.
 */
export class InvalidIdentifierError extends Error {
  static {
    InvalidIdentifierError.prototype.name = "InvalidIdentifierError";
  }
  readonly field: string;
  readonly value: string;
  readonly reason: string;

  constructor(field: string, value: string, reason: string) {
    super(`Invalid ${field}: ${reason}`);
    this.field = field;
    this.value = value;
    this.reason = reason;
  }
}

function validateId(value: string | null | undefined, field: string): string | null {
  if (!value) return null;
  const cleaned = pyStrip(value.replace(INVISIBLE_UNICODE_RE, ""));
  if (!cleaned) return null;
  const n = pyLen(cleaned);
  if (n > ID_MAX_LENGTH) {
    throw new InvalidIdentifierError(
      field,
      value,
      `length ${n} exceeds maximum of ${ID_MAX_LENGTH}`,
    );
  }
  const bad = ID_ALLOWED_RE.exec(cleaned);
  if (bad) {
    throw new InvalidIdentifierError(
      field,
      value,
      `contains disallowed character ${pyReprStr(bad[0])}; allowed characters are letters, digits, and - _ . @ |`,
    );
  }
  return cleaned;
}

/**
 * Validate user_id for safe use as a Redis key fragment and memory scope key.
 *
 * Returns the normalized id, null for empty/anonymous input, or throws InvalidIdentifierError.
 */
export function validateUserId(userId: string | null | undefined): string | null {
  return validateId(userId, "user_id");
}

/** Validate conversation_id for safe use as a Redis key fragment (see {@link validateUserId}). */
export function validateConversationId(conversationId: string | null | undefined): string | null {
  return validateId(conversationId, "conversation_id");
}
