// Port of continuum/utils/secrets.py: masking and redaction of sensitive data.
import { pyLen, pySlice } from "../compat/py-len.js";
import { pyRegExp } from "../compat/py-regex.js";
import { isPlainObject } from "../compat/py-repr.js";

/** Dictionary keys that likely hold secrets (`(?i)` in Python). */
export const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  pyRegExp("(api[_-]?key|secret|token|password|auth|credential|bearer)", { ignoreCase: true }),
  pyRegExp("(access[_-]?key|private[_-]?key|session[_-]?secret)", { ignoreCase: true }),
];

/** Secret-looking substrings replaced by `[REDACTED]` in free text. */
export const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  pyRegExp("sk-[a-zA-Z0-9]{20,}"),
  pyRegExp("pk-lf-[a-zA-Z0-9]+"),
  pyRegExp("sk-lf-[a-zA-Z0-9]+"),
  pyRegExp("Bearer\\s+[a-zA-Z0-9._-]+"),
];

/** Mask a sensitive string, showing only the last N characters. */
export function maskValue(value: string, visibleChars = 4): string {
  if (!value || pyLen(value) <= visibleChars) return "****";
  return `****${pySlice(value, -visibleChars)}`;
}

/** Check if a dictionary key likely contains sensitive data. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((p) => p.test(key));
}

/** Options for {@link redactDict}. */
export interface RedactDictOptions {
  depth?: number;
  maxDepth?: number;
}

/**
 * Recursively redact sensitive values from a dictionary.
 *
 * Handles circular references via identity tracking and returns
 * "[REDACTED - max depth]" at depth limit instead of raw data.
 */
export function redactDict(
  data: Record<string, unknown>,
  options: RedactDictOptions = {},
): Record<string, unknown> {
  return redact(data, options.depth ?? 0, options.maxDepth ?? 5, new Set());
}

function redact(
  data: Record<string, unknown>,
  depth: number,
  maxDepth: number,
  seen: Set<object>,
): Record<string, unknown> {
  if (seen.has(data)) return { _redacted: "[CIRCULAR REFERENCE]" };
  seen.add(data);
  if (depth > maxDepth) return { _redacted: "[REDACTED - max depth exceeded]" };

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (isSensitiveKey(key)) {
      result[key] = typeof value === "string" ? maskValue(value) : "[REDACTED]";
    } else if (isPlainObject(value)) {
      result[key] = redact(value, depth + 1, maxDepth, seen);
    } else if (Array.isArray(value)) {
      // Only dict items are recursed into; strings inside lists are left as-is (as in Python).
      result[key] = value.map((item) =>
        isPlainObject(item) ? redact(item, depth + 1, maxDepth, seen) : item,
      );
    } else if (typeof value === "string") {
      result[key] = redactSensitiveValues(value);
    } else {
      result[key] = value;
    }
  }
  // A plain Set, not a WeakSet: shared non-circular references must be visited again.
  seen.delete(data);
  return result;
}

/** Redact known sensitive patterns from a text string. */
export function redactSensitiveValues(text: string): string {
  let result = text;
  for (const pattern of SENSITIVE_VALUE_PATTERNS)
    result = result.replace(new RegExp(pattern, "g"), "[REDACTED]");
  return result;
}
