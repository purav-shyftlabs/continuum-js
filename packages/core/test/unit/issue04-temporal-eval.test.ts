// Ported from tests/unit/test_issue04_temporal_eval.py @ continuum 2.1.0 (fa2f7de)
// Only TestSecretsRedaction (utils.secrets) is ported here (03-WP1); the temporal and evaluation
// classes belong to their groups' work packages.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { redactDict } from "../../src/index.js";

const secretish = fc.stringMatching(/^[a-z0-9-]{8,24}$/);

describe("test_issue04_temporal_eval", () => {
  describe("TestSecretsRedaction", () => {
    it("test_circular_reference_handled", () => {
      fc.assert(
        fc.property(secretish, (apiKey) => {
          const d: Record<string, unknown> = { name: "test", api_key: apiKey };
          d.loop = d;
          const result = redactDict(d);
          expect(result.loop).toEqual({ _redacted: "[CIRCULAR REFERENCE]" });
          expect(result.api_key).toContain("****");
        }),
      );
    });

    it("test_max_depth_returns_redacted_placeholder", () => {
      fc.assert(
        fc.property(secretish, (secret) => {
          const deep = { l1: { l2: { l3: { l4: { l5: { l6: { api_key: secret } } } } } } };
          const result = redactDict(deep, { maxDepth: 3 }) as {
            l1: { l2: { l3: { l4: object } } };
          };
          // At depth 4, should return redacted placeholder
          const inner = result.l1.l2.l3.l4;
          expect(inner).toHaveProperty("_redacted");
        }),
      );
    });

    it("test_normal_redaction_works", () => {
      fc.assert(
        fc.property(secretish, secretish, (password, token) => {
          const data = { username: "admin", password, config: { token } };
          const result = redactDict(data) as {
            username: unknown;
            password: string;
            config: { token: unknown };
          };
          expect(result.username).toBe("admin");
          expect(result.password).not.toContain(password);
          expect(String(result.config.token)).not.toContain(token);
        }),
      );
    });
  });
});
