// Ported from tests/unit/test_issue01_agent_layer.py @ continuum 2.1.0 (fa2f7de)
// Only TestSecretsRedaction (utils.secrets) is ported here (03-WP1); the agent-layer classes
// belong to the agent group's work packages.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { redactDict } from "../../src/index.js";

const word = fc
  .stringMatching(/^[a-z]{1,8}$/)
  .filter((s) => !/key|secret|token|password|auth|credential|bearer/.test(s));

describe("test_issue01_agent_layer", () => {
  describe("TestSecretsRedaction", () => {
    it("test_redact_dict_handles_circular_reference", () => {
      fc.assert(
        fc.property(fc.string(), (value) => {
          const d: Record<string, unknown> = { key: value };
          d.self = d; // circular reference
          const result = redactDict(d);
          // Should not recurse infinitely
          expect(result.key).toBe(value);
          expect(result.self).toEqual({ _redacted: "[CIRCULAR REFERENCE]" });
        }),
      );
    });

    it("test_redact_dict_max_depth_redacts", () => {
      fc.assert(
        fc.property(fc.array(word, { minLength: 6, maxLength: 6 }), (keys) => {
          let deep: Record<string, unknown> = { f: "secret" };
          for (const k of keys.slice(0, 5).reverse()) deep = { [k]: deep };
          const result = redactDict(deep, { maxDepth: 2 });
          // At depth 3 it should be redacted
          expect(JSON.stringify(result)).toContain("_redacted");
        }),
      );
    });

    it("test_redact_sensitive_key", () => {
      fc.assert(
        fc.property(fc.stringMatching(/^sk-[a-z0-9]{6,20}$/), word, (apiKey, name) => {
          const result = redactDict({ api_key: apiKey, name });
          expect(result.api_key).not.toBe(apiKey);
          expect(result.name).toBe(name);
        }),
      );
    });
  });
});
