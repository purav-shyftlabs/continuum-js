// Ported from tests/unit/test_shared_user_id_collision.py @ continuum 2.1.0 (fa2f7de)
//
// Two people typing the same user_id are the same bucket: same session key, same memory scope. The
// session-key and playground classes; the MemoryClient classes (TestMemoryBucketCollision,
// TestConversationIdAsPartialFix) port with 05-WP3. User ids are generated.
import { MemoryScope } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeSessionId, generateSessionId } from "../../src/index.js";

const user = fc.stringMatching(/^[A-Za-z0-9_.@|-]{1,30}$/);
const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 100 });
};

describe("TestSessionKeyCollision", () => {
  it("test_same_user_id_produces_identical_redis_key", () => {
    run(
      fc.property(user, (u) => {
        const a = computeSessionId(null, u, null);
        const b = computeSessionId(null, u, null);
        expect(a).toBe(b);
        expect(a).toBe(`u:${u}`);
      }),
    );
  });

  it("test_different_user_ids_produce_different_keys", () => {
    run(
      fc.property(user, user, (a, b) => {
        fc.pre(a !== b);
        expect(computeSessionId(null, a, null)).not.toBe(computeSessionId(null, b, null));
        expect(computeSessionId(null, a, null)).toBe(`u:${a}`);
      }),
    );
  });

  it("test_conversation_id_separates_sessions_for_same_user", () => {
    run(
      fc.property(user, user, user, (u, tab1, tab2) => {
        fc.pre(tab1 !== tab2);
        const k1 = computeSessionId(null, u, tab1);
        const k2 = computeSessionId(null, u, tab2);
        expect(k1).not.toBe(k2);
        expect(k1).toContain(u);
        expect(k2).toContain(u);
      }),
    );
  });

  it("test_no_user_id_generates_random_uuid_per_caller", () => {
    const keys = Array.from({ length: 50 }, () => computeSessionId(null, null, null));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("TestPlaygroundScenario", () => {
  it("test_cli_with_empty_enter_gives_unique_ids", () => {
    run(
      fc.property(fc.stringMatching(/^[ \t]*$/), (typed) => {
        expect(typed.trim() || null).toBeNull();
        // Pressing Enter means no user id: each caller gets its own random session.
        expect(computeSessionId(null, typed, null)).not.toBe(computeSessionId(null, typed, null));
        expect(generateSessionId()).not.toBe(generateSessionId());
      }),
    );
  });

  it("test_cli_both_type_same_name_shares_everything", () => {
    run(
      fc.property(user, fc.stringMatching(/^ {0,3}$/), (u, pad) => {
        const a = `${pad}${u}${pad}`.trim() || null;
        const b = `${u}${pad}`.trim() || null;
        expect(a).toBe(b);
        expect(computeSessionId(null, a, null)).toBe(computeSessionId(null, b, null));
        expect(MemoryScope.user(a as string).toIdentifiers()).toEqual(
          MemoryScope.user(b as string).toIdentifiers(),
        );
      }),
    );
  });

  it("test_framework_has_no_uniqueness_enforcement", () => {
    run(
      fc.property(user, (u) => {
        expect(MemoryScope.user(u).toIdentifiers()).toEqual(MemoryScope.user(u).toIdentifiers());
      }),
    );
  });
});
