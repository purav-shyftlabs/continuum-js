// Ported from tests/unit/test_session_identity.py @ continuum 2.1.0 (fa2f7de)
//
// TestRedisProviderMigration: switching hash_session_ids on must not orphan live conversations.
// Two providers share one ioredis-mock store (Python: one fakeredis instance), with generated
// identifiers and contents.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { newMock, redisProvider, SECRET } from "./helpers.js";

const ident = fc.stringMatching(/^[A-Za-z0-9_.@|-]{1,32}$/);
const RUNS = { numRuns: 25 };

describe("TestRedisProviderMigration", () => {
  it("test_redis_provider_migrates_a_legacy_plaintext_session", async () => {
    await fc.assert(
      fc.asyncProperty(ident, ident, fc.string(), async (user, conv, content) => {
        const shared = newMock();
        const legacy = redisProvider(shared, { hash_session_ids: false });
        const oldSid = await legacy.getOrCreateSession(null, user, conv);
        expect(oldSid).toBe(`c:${conv}:u:${user}`);
        await legacy.addMessage(oldSid, { role: "user", content });

        const upgraded = redisProvider(shared, {
          hash_session_ids: true,
          session_id_secret: SECRET,
        });
        const newSid = await upgraded.getOrCreateSession(null, user, conv);
        expect(newSid.startsWith("s_")).toBe(true);
        expect((await upgraded.getMessages(newSid)).map((m) => m.content)).toEqual([content]);

        // The plaintext keys are gone, so the guessable id no longer resolves.
        expect(await shared.exists(legacy._getMetadataKey(oldSid))).toBe(0);
        expect(await shared.exists(legacy._getSessionKey(oldSid))).toBe(0);
      }),
      RUNS,
    );
  });

  it("test_migration_is_idempotent_under_concurrency", async () => {
    await fc.assert(
      fc.asyncProperty(
        ident,
        fc.string(),
        fc.integer({ min: 2, max: 6 }),
        async (user, content, n) => {
          const shared = newMock();
          const legacy = redisProvider(shared, { hash_session_ids: false });
          const oldSid = await legacy.getOrCreateSession(null, user);
          await legacy.addMessage(oldSid, { role: "user", content });

          const init = { hash_session_ids: true, session_id_secret: SECRET };
          const workers = Array.from({ length: n }, () => redisProvider(shared, init));
          const results = await Promise.all(workers.map((w) => w.getOrCreateSession(null, user)));

          expect(new Set(results).size).toBe(1); // all agree on one id
          const messages = await workers[0]!.getMessages(results[0]!);
          expect(messages.map((m) => m.content)).toEqual([content]);
        },
      ),
      RUNS,
    );
  });
});
