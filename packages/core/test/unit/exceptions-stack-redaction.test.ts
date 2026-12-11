// New tests (redaction audit): an OrchestratorError's stack header carries the redacted toString(),
// like Python's traceback last line (str(exc)), so logged tracebacks never print the raw secret.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ConfigurationError, OrchestratorError } from "../../src/index.js";
import { JSONFormatter } from "../../src/logging/formatters.js";
import { Formatter, LogRecord } from "../../src/logging/logger.js";

const secret = fc.oneof(
  fc.stringMatching(/^sk-[a-zA-Z0-9]{20,30}$/),
  fc.stringMatching(/^[a-zA-Z0-9]{20,30}$/).map((t) => `Bearer ${t}`),
);
const cls = fc.constantFrom(OrchestratorError, ConfigurationError);

describe("exception stack redaction", () => {
  it("stack header is the redacted toString and keeps the frames", () => {
    fc.assert(
      fc.property(cls, secret, (C, key) => {
        const e = new C(`upstream rejected key ${key}`, { shouldReport: false });
        expect(e.stack).not.toContain(key);
        expect(e.stack?.startsWith(`${e.name}: ${e.toString()}\n`)).toBe(true);
        expect(e.stack).toMatch(/\n\s+at /);
        expect(e.message).toContain(key);
      }),
    );
  });

  it("formatException and JSONFormatter tracebacks never contain the secret", () => {
    fc.assert(
      fc.property(cls, secret, (C, key) => {
        const e = new C(`provider rejected ${key}`, { shouldReport: false });
        expect(new Formatter().formatException(e)).not.toContain(key);
        const record = new LogRecord({
          name: "t",
          level: 40,
          msg: "run failed: %s",
          args: [e],
          excInfo: e,
        });
        expect(new JSONFormatter().format(record)).not.toContain(key);
      }),
    );
  });
});
