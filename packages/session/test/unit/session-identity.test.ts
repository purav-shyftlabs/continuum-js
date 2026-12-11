// Ported from tests/unit/test_session_identity.py @ continuum 2.1.0 (fa2f7de)
//
// Session ids must not be derivable from the identifiers they scope: HMAC under a deployment
// secret, deterministic, fail-closed config. Identifiers and secrets are generated. The provider
// classes (TestProvidersHonourTheConfig, TestRedisProviderMigration) port with 05-WP6.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import {
  ALLOW_INSECURE_ENV,
  InsecureConfigurationError,
  InvalidIdentifierError,
  SETTINGS_FIELDS,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  computeSessionId,
  legacySessionId,
  SessionConfig,
  SessionConfigurationError,
} from "../../src/index.js";

const SECRET = "d27d3f15bdd2236ac32c8333ddc38b0546f49a7db0276293b93ae4174d597641";

// Valid identifiers (validate_* accepts letters, digits and - _ . @ |) and strong secrets.
const ident = fc.stringMatching(/^[A-Za-z0-9_.@|-]{1,40}$/);
const secret = fc.stringMatching(/^[0-9a-f]{64}$/);
const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 100 });
};

describe("TestDerivation", () => {
  it("test_without_a_secret_the_legacy_plaintext_scheme_is_unchanged", () => {
    run(
      fc.property(ident, ident, (user, conv) => {
        expect(computeSessionId(null, user, conv)).toBe(`c:${conv}:u:${user}`);
        expect(computeSessionId(null, user, null)).toBe(`u:${user}`);
      }),
    );
  });

  it("test_with_a_secret_the_id_is_opaque", () => {
    run(
      fc.property(ident, ident, secret, (user, conv, s) => {
        const sid = computeSessionId(null, user, conv, { secret: s });
        expect(sid).toMatch(/^s_[0-9a-f]{32}$/);
        expect(sid).not.toContain(`u:${user}`);
        expect(sid).not.toContain(`c:${conv}`);
      }),
    );
  });

  it("test_derivation_stays_deterministic", () => {
    run(
      fc.property(ident, fc.option(ident, { nil: null }), secret, (user, conv, s) => {
        expect(computeSessionId(null, user, conv, { secret: s })).toBe(
          computeSessionId(null, user, conv, { secret: s }),
        );
      }),
    );
  });

  it("test_an_unkeyed_hash_would_not_have_helped", () => {
    run(
      fc.property(ident, ident, secret, (user, conv, s) => {
        const guessable = bytesToHex(sha256(`c:${conv}:u:${user}`));
        const sid = computeSessionId(null, user, conv, { secret: s });
        expect(sid).not.toBe(guessable);
        expect(sid).not.toContain(guessable.slice(0, 32));
      }),
    );
  });

  it("test_the_secret_is_what_makes_it_unguessable", () => {
    run(
      fc.property(ident, ident, secret, secret, (user, conv, a, b) => {
        fc.pre(a !== b);
        expect(computeSessionId(null, user, conv, { secret: a })).not.toBe(
          computeSessionId(null, user, conv, { secret: b }),
        );
      }),
    );
  });

  it("test_distinct_identifiers_stay_distinct", () => {
    run(
      fc.property(
        fc.uniqueArray(fc.tuple(ident, ident), {
          minLength: 2,
          maxLength: 6,
          selector: (t) => t.join("\0"),
        }),
        secret,
        (pairs, s) => {
          const ids = pairs.map(([u, c]) => computeSessionId(null, u, c, { secret: s }));
          expect(new Set(ids).size).toBe(pairs.length);
        },
      ),
    );
  });

  it("test_the_namespace_separation_survives_hashing", () => {
    run(
      fc.property(ident, ident, secret, (a, b, s) => {
        expect(() => computeSessionId(null, `${a}:${b}`, null, { secret: s })).toThrow(
          InvalidIdentifierError,
        );
        expect(computeSessionId(null, b, null, { secret: s })).not.toBe(
          computeSessionId(null, b, a, { secret: s }),
        );
      }),
    );
  });

  it("test_an_explicit_session_id_is_passed_through_untouched", () => {
    // Unvalidated: any non-empty string, even one validation would reject.
    run(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.option(ident, { nil: null }),
        secret,
        (sid, user, s) => {
          expect(computeSessionId(sid, user, null, { secret: s })).toBe(sid);
        },
      ),
    );
  });

  it("test_anonymous_sessions_get_a_random_id", () => {
    const ids = Array.from({ length: 50 }, () =>
      computeSessionId(null, null, null, { secret: SECRET }),
    );
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("test_user_identifiers_never_appear_in_the_key", () => {
    run(
      fc.property(
        fc.stringMatching(/^[a-z]{6,12}$/),
        fc.stringMatching(/^[a-z]{3,8}\.[a-z]{2,3}$/),
        secret,
        (name, domain, s) => {
          const sid = computeSessionId(null, `${name}@${domain}`, null, { secret: s });
          expect(sid).not.toContain(name);
          expect(sid).not.toContain("@");
        },
      ),
    );
  });
});

describe("TestLegacyKey", () => {
  it("test_legacy_key_is_the_plaintext_form", () => {
    run(
      fc.property(ident, ident, (user, conv) => {
        expect(legacySessionId(null, user, conv)).toBe(`c:${conv}:u:${user}`);
        expect(legacySessionId(null, user, null)).toBe(`u:${user}`);
      }),
    );
  });

  it("test_no_legacy_form_for_an_explicit_id", () => {
    run(
      fc.property(fc.string({ minLength: 1 }), fc.option(ident, { nil: null }), (sid, user) => {
        expect(legacySessionId(sid, user, null)).toBeNull();
      }),
    );
  });

  it("test_no_legacy_form_for_an_anonymous_session", () => {
    for (const blank of [null, undefined, "", "  ", "​"]) {
      expect(legacySessionId(null, blank, null)).toBeNull();
    }
  });
});

describe("TestConfigValidation", () => {
  it("test_hashing_without_a_secret_is_a_startup_error", () => {
    expect(() => new SessionConfig({ hash_session_ids: true, session_id_secret: null })).toThrow(
      SessionConfigurationError,
    );
    expect(() => new SessionConfig({ hash_session_ids: true, session_id_secret: null })).toThrow(
      /session_id_secret/,
    );
  });

  it("test_hashing_with_a_secret_is_accepted", () => {
    run(
      fc.property(secret, (s) => {
        const cfg = new SessionConfig({ hash_session_ids: true, session_id_secret: s });
        expect(cfg.hash_session_ids).toBe(true);
        expect(cfg.active_session_id_secret).toBe(s);
      }),
    );
  });

  it("test_hashing_off_is_the_default", () => {
    expect(SETTINGS_FIELDS.session_hash_ids[1]).toBe(false);
    expect(new SessionConfig({ hash_session_ids: false }).active_session_id_secret).toBeNull();
  });

  it("test_a_blank_secret_does_not_count_as_configured", () => {
    run(
      fc.property(fc.stringMatching(/^[ \t\n\r\f\v]*$/), (blank) => {
        expect(
          () => new SessionConfig({ hash_session_ids: true, session_id_secret: blank }),
        ).toThrow(/session_id_secret/);
      }),
    );
  });
});

describe("TestSecretStrength", () => {
  const WEAK = ["abc", "your-secret-key", "# required when SESSION_HASH_IDS=true", "a".repeat(31)];

  it.each(WEAK)("test_a_weak_secret_is_refused_at_startup[%s]", (value) => {
    vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
    expect(() => new SessionConfig({ hash_session_ids: true, session_id_secret: value })).toThrow(
      InsecureConfigurationError,
    );
  });

  it("test_a_generated_secret_is_accepted", () => {
    vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
    run(
      fc.property(fc.stringMatching(/^[0-9a-zA-Z]{32,80}$/), (s) => {
        fc.pre(!s.toLowerCase().includes("changeme"));
        expect(
          new SessionConfig({ hash_session_ids: true, session_id_secret: s })
            .active_session_id_secret,
        ).toBe(s);
      }),
    );
  });

  it("test_a_known_placeholder_is_refused", () => {
    vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
    expect(
      () =>
        new SessionConfig({
          hash_session_ids: true,
          session_id_secret: "CHANGEME_generate_with_openssl_rand_hex_32",
        }),
    ).toThrow(InsecureConfigurationError);
  });

  it("test_the_escape_hatch_allows_local_development", () => {
    vi.stubEnv(ALLOW_INSECURE_ENV, "1");
    const cfg = new SessionConfig({ hash_session_ids: true, session_id_secret: "abc" });
    expect(cfg.active_session_id_secret).toBe("abc");
  });

  it("test_the_escape_hatch_does_not_rescue_a_missing_secret", () => {
    vi.stubEnv(ALLOW_INSECURE_ENV, "1");
    expect(() => new SessionConfig({ hash_session_ids: true, session_id_secret: null })).toThrow(
      SessionConfigurationError,
    );
  });

  it("test_no_secret_is_required_when_hashing_is_off", () => {
    vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
    expect(new SessionConfig({ hash_session_ids: false }).active_session_id_secret).toBeNull();
  });

  it("test_a_weak_secret_is_ignored_when_hashing_is_off", () => {
    vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
    run(
      fc.property(fc.string({ maxLength: 31 }), (weak) => {
        const cfg = new SessionConfig({ hash_session_ids: false, session_id_secret: weak });
        expect(cfg.active_session_id_secret).toBeNull();
      }),
    );
  });
});

describe("TestEnvTemplatePlaceholder", () => {
  const template = (): Record<string, string> =>
    parseEnv(readFileSync(new URL("../../../../.env.template", import.meta.url), "utf8")) as Record<
      string,
      string
    >;

  it("test_the_template_ships_a_placeholder", () => {
    expect(template().SESSION_ID_SECRET).toBeTruthy();
  });

  it("test_the_shipped_placeholder_is_refused_at_startup", () => {
    vi.stubEnv(ALLOW_INSECURE_ENV, undefined);
    expect(
      () =>
        new SessionConfig({
          hash_session_ids: true,
          session_id_secret: template().SESSION_ID_SECRET ?? null,
        }),
    ).toThrow(InsecureConfigurationError);
  });

  it("test_the_template_does_not_enable_hashing", () => {
    expect(template().SESSION_HASH_IDS).toBe("false");
  });

  it("test_no_value_in_the_template_is_a_mis_parsed_comment", () => {
    const offenders = Object.entries(template())
      .filter(([, v]) => v.startsWith("#"))
      .map(([k]) => k);
    expect(offenders).toEqual([]);
  });
});
