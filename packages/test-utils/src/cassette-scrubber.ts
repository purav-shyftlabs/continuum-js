// Record-time scrubber for LLM cassettes (spec 08 section 3.5): secrets are never written.
// Headers are allow-listed (auth, cookie, x-api-key, anthropic-version, api-key and every SDK
// header go), and any string, key or URL that looks like an API key or a bearer token is
// redacted. scripts/conformance/scan-cassettes.ts uses the same rules as the CI backstop.

/** What a redacted secret is replaced with. */
export const REDACTED = "<redacted>";

// Same rules as the scanner. Key rules need a left boundary so "ask-user" or "risk-…" survive.
const SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

/** The only headers a cassette keeps (request and response). */
const KEPT_HEADERS: ReadonlySet<string> = new Set(["content-type"]);

/** `text` with every key-like or bearer-token substring replaced by {@link REDACTED}. */
export function scrubString(text: string): string {
  return SECRET_PATTERNS.reduce((s, re) => s.replace(re, REDACTED), text);
}

/** A deep copy of a JSON value with every string (and object key) scrubbed. */
export function scrubValue<T>(value: T): T {
  if (typeof value === "string") return scrubString(value) as T;
  if (Array.isArray(value)) return value.map(scrubValue) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [scrubString(k), scrubValue(v)]),
    ) as T;
  }
  return value;
}

/** Only the allow-listed headers, names lower-cased, values scrubbed. */
export function scrubHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (KEPT_HEADERS.has(k.toLowerCase())) out[k.toLowerCase()] = scrubString(v);
  }
  return out;
}
