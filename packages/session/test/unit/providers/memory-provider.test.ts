// Ported from tests/unit/test_session_identity.py @ continuum 2.1.0 (fa2f7de)
//
// The memory-provider half of TestProvidersHonourTheConfig: the in-process fallback derives ids
// like the Redis provider (HMAC-keyed when configured) and moves a legacy plaintext session under
// its hashed id on first touch. Identifiers and contents are generated. TestRedisProviderMigration
// is in @shyftlabs/continuum-session-redis.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemorySessionProvider, SessionConfig } from "../../../src/index.js";

const SECRET = "d27d3f15bdd2236ac32c8333ddc38b0546f49a7db0276293b93ae4174d597641";
const ident = fc.stringMatching(/^[A-Za-z0-9_.@|-]{1,32}$/);
const RUNS = { numRuns: 40 };
const hashed = () => new SessionConfig({ hash_session_ids: true, session_id_secret: SECRET });

describe("TestProvidersHonourTheConfig", () => {
  it("test_memory_provider_hashes_when_configured", () => {
    const p = new MemorySessionProvider(hashed());
    fc.assert(
      // "user-" keeps the id from being a substring of the hex digest by chance.
      fc.property(ident, ident, (name, conv) => {
        const user = `user-${name}`;
        const sid = p._computeSessionId(null, user, conv);
        expect(sid).toMatch(/^s_[0-9a-f]{32}$/);
        expect(sid).not.toContain(user);
      }),
      RUNS,
    );
  });

  it("test_memory_provider_is_plaintext_by_default", () => {
    const p = new MemorySessionProvider(new SessionConfig({ hash_session_ids: false }));
    fc.assert(
      fc.property(ident, ident, (user, conv) => {
        expect(p._computeSessionId(null, user, conv)).toBe(`c:${conv}:u:${user}`);
      }),
      RUNS,
    );
  });

  it("test_memory_provider_round_trips_a_hashed_session", async () => {
    await fc.assert(
      fc.asyncProperty(ident, ident, fc.string(), async (user, conv, content) => {
        const p = new MemorySessionProvider(hashed());
        const sid = await p.getOrCreateSession(null, user, conv);
        await p.addMessage(sid, { role: "user", content });
        // Same identifiers must resolve back to the same session.
        const again = await p.getOrCreateSession(null, user, conv);
        expect(again).toBe(sid);
        expect(await p.getMessages(again)).toHaveLength(1);
      }),
      RUNS,
    );
  });

  it("test_memory_provider_migrates_a_legacy_plaintext_session", async () => {
    await fc.assert(
      fc.asyncProperty(ident, ident, fc.string(), async (user, conv, content) => {
        // Written before the upgrade, under the plaintext scheme.
        const legacy = new MemorySessionProvider(new SessionConfig({ hash_session_ids: false }));
        const oldSid = await legacy.getOrCreateSession(null, user, conv);
        expect(oldSid).toBe(`c:${conv}:u:${user}`);
        await legacy.addMessage(oldSid, { role: "user", content });

        // Same store, now with hashing switched on.
        const upgraded = new MemorySessionProvider(hashed());
        upgraded._store = legacy._store;
        const newSid = await upgraded.getOrCreateSession(null, user, conv);
        expect(newSid.startsWith("s_")).toBe(true);
        expect((await upgraded.getMessages(newSid)).map((m) => m.content)).toEqual([content]);
        expect(upgraded._store.has(oldSid)).toBe(false); // migrated, not copied
      }),
      RUNS,
    );
  });
});
