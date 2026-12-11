// TS-only: spec 05 sections 3.1 and 3.5 rules with no direct Python test: the ownership rule order
// over every input, the exact refusal texts, the error hierarchy and SessionConfig defaults.
import { pyReprStr, settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { expect, it, describe as suite } from "vitest";
import {
  BaseSessionProvider,
  describe,
  evaluateOwnership,
  MISMATCH,
  NO_PRINCIPAL,
  OwnershipCheck,
  SessionConfig,
  SessionConfigurationError,
  SessionConnectionError,
  SessionError,
  SessionMessageLimitError,
  SessionNotCreatedError,
  SessionNotEnabledError,
  SessionNotFoundError,
  SessionOwnershipError,
  sessionMessagesKey,
  sessionMetadataKey,
  UNVERIFIABLE,
} from "../../src/index.js";

const id = fc.option(fc.string({ maxLength: 6 }), { nil: null });
const mode = fc.constantFrom("open", "audit", "enforce") as fc.Arbitrary<
  "open" | "audit" | "enforce"
>;

/** spec 05 section 3.5, written independently of the implementation. */
function expectedProblem(
  stored: string | null,
  principal: string | null,
  require: boolean,
  unverifiable: boolean,
) {
  if (principal === null && !require) return null;
  if (unverifiable) return UNVERIFIABLE;
  if (stored === null) return null;
  if (principal === null) return NO_PRINCIPAL;
  return principal !== stored ? MISMATCH : null;
}

suite("ownership rules", () => {
  it("problem, allowed and clean follow the rule order for every input", () => {
    fc.assert(
      fc.property(
        id,
        id,
        mode,
        fc.boolean(),
        fc.boolean(),
        (stored, principal, m, require, unverifiable) => {
          const check = evaluateOwnership({
            storedUserId: stored,
            principal,
            mode: m,
            requirePrincipal: require,
            unverifiable,
          });
          const problem = expectedProblem(stored, principal, require, unverifiable);
          expect(check.problem).toBe(problem);
          expect(check.allowed).toBe(problem === null || m !== "enforce");
          expect(check.clean).toBe(check.allowed && problem === null);
          expect(Object.isFrozen(check)).toBe(true);
        },
      ),
    );
  });

  it("defaults are mode open, no principal required, verifiable", () => {
    fc.assert(
      fc.property(id, id, (stored, principal) => {
        expect(evaluateOwnership({ storedUserId: stored, principal })).toEqual(
          evaluateOwnership({
            storedUserId: stored,
            principal,
            mode: "open",
            requirePrincipal: false,
            unverifiable: false,
          }),
        );
        expect(evaluateOwnership({ storedUserId: stored, principal }).allowed).toBe(true);
      }),
    );
  });

  it("describe texts are exact and never name anything but the session id", () => {
    fc.assert(
      fc.property(fc.string(), fc.string({ minLength: 1 }), (sid, other) => {
        const r = pyReprStr(sid);
        expect(describe(MISMATCH, sid)).toBe(
          `session_id=${r} belongs to a different principal. A session id names storage; it is not authorization on its own.`,
        );
        expect(describe(NO_PRINCIPAL, sid)).toBe(
          `session_id=${r} is owned, but no principal was bound for this call. Bind the caller's verified identity with continuum.session.bind_principal() at your auth boundary.`,
        );
        expect(describe(UNVERIFIABLE, sid)).toBe(
          `ownership of session_id=${r} could not be verified because session persistence is degraded. Refusing rather than assuming the session is unowned.`,
        );
        fc.pre(![MISMATCH, NO_PRINCIPAL, UNVERIFIABLE].includes(other));
        expect(describe(other, sid)).toBe(`session_id=${r} failed the ownership check (${other}).`);
      }),
    );
  });

  it("OwnershipCheck defaults to no problem", () => {
    expect(new OwnershipCheck(true)).toEqual(new OwnershipCheck(true, null));
  });
});

suite("errors", () => {
  const CLASSES = [
    SessionNotEnabledError,
    SessionConfigurationError,
    SessionConnectionError,
    SessionNotFoundError,
    SessionNotCreatedError,
    SessionOwnershipError,
  ];

  it.each(CLASSES)("%o is a SessionError named after its Python class", (Cls) => {
    fc.assert(
      fc.property(fc.string(), fc.option(fc.string(), { nil: undefined }), (msg, sid) => {
        const cause = new Error("inner");
        const e = new Cls(msg, { sessionId: sid, originalError: cause });
        expect(e).toBeInstanceOf(SessionError);
        expect(e).toBeInstanceOf(Error);
        expect(e.name).toBe(Cls.name);
        expect(e.message).toBe(msg);
        expect(e.sessionId).toBe(sid ?? null);
        expect(e.originalError).toBe(cause);
        expect(e.cause).toBe(cause);
        expect(new Cls(msg).originalError).toBeNull();
      }),
    );
  });

  it("SessionMessageLimitError carries the counts", () => {
    fc.assert(
      fc.property(fc.string(), fc.nat(), fc.nat(), (sid, n, max) => {
        const e = new SessionMessageLimitError(`Session message limit exceeded: ${n} >= ${max}`, {
          sessionId: sid,
          currentCount: n,
          maxMessages: max,
        });
        expect([e.name, e.sessionId, e.currentCount, e.maxMessages]).toEqual([
          "SessionMessageLimitError",
          sid,
          n,
          max,
        ]);
      }),
    );
  });
});

suite("SessionConfig", () => {
  it("defaults come from settings at construction time", () => {
    const saved = { ...settings };
    try {
      fc.assert(
        fc.property(
          fc.string(),
          fc.integer({ min: 1, max: 10 ** 7 }),
          fc.boolean(),
          (prefix, ttl, enabled) => {
            Object.assign(settings, {
              sessionKeyPrefix: prefix,
              sessionTtlSeconds: ttl,
              sessionEnabled: enabled,
              sessionHashIds: false,
            });
            const c = new SessionConfig();
            expect([c.key_prefix, c.ttl_seconds, c.enabled]).toEqual([prefix, ttl, enabled]);
            expect([
              c.provider,
              c.message_limit_strategy,
              c.sliding_window_trim_count,
              c.strict_sessions,
            ]).toEqual(["redis", "sliding_window", 100, false]);
          },
        ),
      );
    } finally {
      Object.assign(settings, saved);
    }
  });

  it("redis_max_connections is floored at 10", () => {
    fc.assert(
      fc.property(fc.integer({ min: -100, max: 1000 }), (n) => {
        expect(
          new SessionConfig({ redis_max_connections: n, hash_session_ids: false })
            .redis_max_connections,
        ).toBe(Math.max(n, 10));
      }),
    );
  });

  it("is_configured: false when disabled, redis needs a host, anything else is a ValueError", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (host, provider) => {
        const base = { hash_session_ids: false, redis_host: host };
        expect(new SessionConfig({ ...base, enabled: false, provider }).is_configured()).toBe(
          false,
        );
        expect(new SessionConfig({ ...base, enabled: true }).is_configured()).toBe(host !== "");
        fc.pre(provider !== "redis");
        expect(() =>
          new SessionConfig({ ...base, enabled: true, provider }).is_configured(),
        ).toThrow(
          expect.objectContaining({
            name: "ValueError",
            message: `Unknown session provider: '${provider}'. Supported providers: 'redis'. Check the SESSION_PROVIDER environment variable.`,
          }),
        );
      }),
    );
  });

  it("get_redis_url", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.nat(65535),
        fc.option(fc.string(), { nil: null }),
        fc.nat(15),
        fc.boolean(),
        (host, port, pw, db, ssl) => {
          const c = new SessionConfig({
            hash_session_ids: false,
            redis_host: host,
            redis_port: port,
            redis_password: pw,
            redis_db: db,
            redis_ssl: ssl,
          });
          expect(c.get_redis_url()).toBe(
            `${ssl ? "rediss" : "redis"}://${pw ? `:${pw}@` : ""}${host}:${port}/${db}`,
          );
        },
      ),
    );
  });

  it("the secret check is the exact Python message", () => {
    expect(() => new SessionConfig({ hash_session_ids: true, session_id_secret: " " })).toThrow(
      "hash_session_ids=True requires session_id_secret (SESSION_ID_SECRET). A plain hash of a guessable input is still guessable, so the secret is what makes the id unguessable — without it, hashing would only change how keys look. Set the same value in every process and keep it stable across restarts; changing it re-derives every session id.",
    );
  });
});

suite("provider contract", () => {
  it("storage keys and async dispose", async () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (prefix, sid) => {
        expect(sessionMetadataKey(prefix, sid)).toBe(`${prefix}:${sid}:metadata`);
        expect(sessionMessagesKey(prefix, sid)).toBe(`${prefix}:${sid}:messages`);
      }),
    );
    let closed = 0;
    class P extends BaseSessionProvider {
      getOrCreateSession = async () => "s";
      addMessage = async () => {};
      getMessages = async () => [];
      getSessionMetadata = async () => null;
      clearSession = async () => true;
      deleteSession = async () => true;
      updateSessionMetadata = async () => true;
      close = async () => {
        closed++;
      };
      get providerName() {
        return "p";
      }
      get isInitialized() {
        return true;
      }
    }
    {
      await using _p = new P();
    }
    expect(closed).toBe(1);
  });
});
