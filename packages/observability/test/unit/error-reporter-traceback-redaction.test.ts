// New tests (redaction audit): ErrorReporter's traceback field never carries an OrchestratorError's raw
// message; Python's _build_error_data never sends it un-redacted either.
import { ConfigurationError, OrchestratorError } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ErrorReporter } from "../../src/error-reporter.js";

const secret = fc.oneof(
  fc.stringMatching(/^sk-[a-zA-Z0-9]{20,30}$/),
  fc.stringMatching(/^sk-lf-[a-zA-Z0-9]{20,30}$/),
  fc.stringMatching(/^[a-zA-Z0-9]{20,30}$/).map((t) => `Bearer ${t}`),
);

describe("ErrorReporter traceback redaction", () => {
  it("traceback and message never contain the secret", () => {
    fc.assert(
      fc.property(fc.constantFrom(OrchestratorError, ConfigurationError), secret, (C, key) => {
        const e = new C(`upstream rejected key ${key}`, { shouldReport: false });
        const data = new ErrorReporter()._buildErrorData(e);
        expect(JSON.stringify(data)).not.toContain(key);
        expect(String(data.traceback)).toMatch(/\n\s+at /);
      }),
    );
  });
});
