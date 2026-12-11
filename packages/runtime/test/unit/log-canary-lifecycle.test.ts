// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
//
// The startup configuration-validation canary: messages name the field, never its value.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { validateConfiguration } from "../../src/index.js";

describe("TestCredentialsNeverReachTheLog", () => {
  it("test_startup_config_validation_names_fields_not_values", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9]{12,40}$/), (fakeKey) => {
        overrideSettings({
          sessionIdSecret: fakeKey,
          langfuseSecretKey: fakeKey,
          openaiApiKey: fakeKey,
          // Force problems, or there is nothing to inspect.
          sessionEnabled: true,
          sessionRedisHost: "",
          memoryEnabled: true,
          qdrantHost: "",
        });
        const [errors, warnings] = validateConfiguration();
        expect(errors.length + warnings.length).toBeGreaterThan(0);
        const rendered = [...errors, ...warnings].map((c) => c.message + c.field).join(" ");
        expect(rendered).not.toContain(fakeKey);
      }),
      { numRuns: 50 },
    );
  });
});
