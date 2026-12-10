// Ported from tests/unit/security/test_secrets_guard.py @ continuum 2.1.0 (fa2f7de)
//
// The fail-closed data-store credential guard (F8/D2/D4): the pure `isWeakSecret` classifier and the
// `enforceCredential` gate. Python's parametrised values are kept as the node ids; each test also
// checks the rule over generated variants (padding, casing, generated strong secrets).
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  ALLOW_INSECURE_ENV,
  enforceCredential,
  getLogger,
  InsecureConfigurationError,
  isWeakSecret,
  printf,
} from "../../../src/index.js";

/** Random hex of a given length: what `openssl rand -hex` produces. */
const hex = (min: number, max = min): fc.Arbitrary<string> =>
  fc.string({ unit: fc.constantFrom(..."0123456789abcdef"), minLength: min, maxLength: max });
const pad = fc.constantFrom("", " ", "\t", "\n", "　", "\u0085");
const randomCase = (s: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((up) => Array.from(s, (c, i) => (up[i] ? c.toUpperCase() : c)).join(""));

/** Capture the guard's warnings as rendered text (Python test patches `logger.warning`). */
function captureWarnings(): string[] {
  const warnings: string[] = [];
  vi.spyOn(getLogger("continuum.security.secrets_guard"), "warning").mockImplementation(
    (msg, ...args) => {
      warnings.push(printf(String(msg), args));
    },
  );
  return warnings;
}

describe("test_secrets_guard", () => {
  describe("TestIsWeakSecret", () => {
    const weak: [string, string | null][] = [
      ["None", null],
      ["", ""],
      ["   ", "   "],
      ["sdk123456789", "sdk123456789"],
      ["myredissecret", "myredissecret"],
      ["MyRedisSecret", "MyRedisSecret"], // case-insensitive
      ["CHANGEME_generate_with_openssl_rand_hex_32", "CHANGEME_generate_with_openssl_rand_hex_32"],
      ["changeme", "changeme"],
    ];
    it.each(weak)("test_weak_values[%s]", (_id, value) => {
      expect(isWeakSecret(value)).toBe(true);
      if (value === null) return;
      // Any padding and any casing of a weak value is still weak.
      fc.assert(
        fc.property(pad, randomCase(value), pad, (a, v, b) => {
          expect(isWeakSecret(a + v + b)).toBe(true);
        }),
      );
    });

    const strong = [
      "f3a1c0de9b8877665544332211aabbccddeeff00112233445566778899aabbcc",
      "a-genuinely-strong-passphrase-2026",
      "S3cure!Redis#Pw",
    ];
    it.each(strong)("test_strong_values[%s]", (value) => {
      expect(isWeakSecret(value)).toBe(false);
      fc.assert(
        fc.property(hex(1, 64), pad, (h, p) => {
          fc.pre(!h.includes("changeme"));
          expect(isWeakSecret(p + value + h + p)).toBe(false);
        }),
      );
    });
  });

  describe("TestEnforceCredential", () => {
    it("test_strong_credential_passes", () => {
      fc.assert(
        fc.property(hex(48), (secret) => {
          enforceCredential({
            service: "Session Redis",
            credential: secret,
            envVar: "SESSION_REDIS_PASSWORD",
          });
        }),
      );
    });

    it("test_weak_credential_raises", () => {
      vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
      expect(() =>
        enforceCredential({
          service: "Session Redis",
          credential: "myredissecret",
          envVar: "SESSION_REDIS_PASSWORD",
        }),
      ).toThrow(/SESSION_REDIS_PASSWORD/);
      expect(() =>
        enforceCredential({
          service: "Session Redis",
          credential: "myredissecret",
          envVar: "SESSION_REDIS_PASSWORD",
        }),
      ).toThrow(InsecureConfigurationError);
    });

    it("test_blank_credential_raises", () => {
      vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
      fc.assert(
        fc.property(fc.constantFrom(null, undefined, ""), pad, (blank, p) => {
          const credential = blank === "" ? p : blank;
          expect(() =>
            enforceCredential({ service: "Qdrant", credential, envVar: "QDRANT_API_KEY" }),
          ).toThrow(InsecureConfigurationError);
        }),
      );
    });

    it("test_escape_hatch_downgrades_to_warning", () => {
      fc.assert(
        fc.property(pad, randomCase("true"), fc.constantFrom("1", "yes", "on"), (p, t, other) => {
          for (const value of [`${p}${t}${p}`, other]) {
            vi.stubEnv(ALLOW_INSECURE_ENV, value);
            const warnings = captureWarnings();
            // Must NOT raise when the hatch is set.
            enforceCredential({
              service: "Session Redis",
              credential: "myredissecret",
              envVar: "SESSION_REDIS_PASSWORD",
            });
            expect(warnings.length, "expected a warning when escape hatch is set").toBe(1);
            expect(warnings[0]).toContain(`${ALLOW_INSECURE_ENV}=1`);
            vi.restoreAllMocks();
          }
        }),
      );
    });

    it("test_escape_hatch_false_value_still_raises", () => {
      fc.assert(
        fc.property(fc.constantFrom("0", "false", "no", "off", "y", "", "2"), (value) => {
          vi.stubEnv(ALLOW_INSECURE_ENV, value);
          expect(() =>
            enforceCredential({
              service: "Session Redis",
              credential: "myredissecret",
              envVar: "SESSION_REDIS_PASSWORD",
            }),
          ).toThrow(InsecureConfigurationError);
        }),
      );
    });
  });

  describe("TestMinimumLength", () => {
    const STRONG = "d27d3f15bdd2236ac32c8333ddc38b0546f49a7db0276293b93ae4174d597641";

    it.each([
      "abc",
      "your-secret-key", // a placeholder nobody thought to replace
      "# required when SESSION_HASH_IDS=true", // a mis-parsed inline comment
      "short-but-random-x9",
    ])("test_values_under_the_floor_are_weak[%s]", (value) => {
      expect(isWeakSecret(value, { minLength: 32 })).toBe(true);
    });

    it("test_a_full_length_secret_passes", () => {
      expect(isWeakSecret(STRONG, { minLength: 32 })).toBe(false);
      fc.assert(
        fc.property(hex(32, 80), (s) => {
          expect(isWeakSecret(s, { minLength: 32 })).toBe(false);
        }),
      );
    });

    it("test_exactly_at_the_floor_passes", () => {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 80 }), (n) => {
          expect(isWeakSecret("a".repeat(n), { minLength: n })).toBe(false);
        }),
      );
    });

    it("test_one_short_of_the_floor_fails", () => {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 80 }), (n) => {
          expect(isWeakSecret("a".repeat(n - 1), { minLength: n })).toBe(true);
        }),
      );
    });

    it("test_length_is_measured_after_stripping", () => {
      // Trailing whitespace is not entropy.
      fc.assert(
        fc.property(hex(1, 31), fc.array(pad, { minLength: 1, maxLength: 20 }), (s, ws) => {
          expect(isWeakSecret(s + ws.join("").padEnd(12), { minLength: 32 })).toBe(true);
        }),
      );
    });

    it("test_existing_callers_are_unaffected", () => {
      expect(isWeakSecret("S3cure!Redis#Pw")).toBe(false);
      expect(isWeakSecret("S3cure!Redis#Pw", { minLength: 0 })).toBe(false);
      fc.assert(
        fc.property(hex(1, 31), (s) => {
          expect(isWeakSecret(s)).toBe(isWeakSecret(s, { minLength: 0 }));
        }),
      );
    });

    it("test_a_known_placeholder_is_still_weak_at_any_length", () => {
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 40 }), (n) => {
          expect(isWeakSecret("CHANGEME_generate_with_openssl_rand_hex_32", { minLength: n })).toBe(
            true,
          );
        }),
      );
    });

    it("test_enforce_credential_applies_the_floor", () => {
      vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
      fc.assert(
        fc.property(hex(1, 31), (short) => {
          expect(() =>
            enforceCredential({
              service: "Session id hashing",
              credential: short,
              envVar: "SESSION_ID_SECRET",
              minLength: 32,
            }),
          ).toThrow(InsecureConfigurationError);
        }),
      );
    });

    it("test_enforce_credential_passes_a_strong_secret", () => {
      enforceCredential({
        service: "Session id hashing",
        credential: STRONG,
        envVar: "SESSION_ID_SECRET",
        minLength: 32,
      });
    });

    it("test_escape_hatch_still_applies", () => {
      // Local development must not be blocked by the floor.
      vi.stubEnv(ALLOW_INSECURE_ENV, "1");
      captureWarnings();
      fc.assert(
        fc.property(hex(1, 31), (short) => {
          enforceCredential({
            service: "Session id hashing",
            credential: short,
            envVar: "SESSION_ID_SECRET",
            minLength: 32,
          });
        }),
      );
    });
  });
});
