// Ported from tests/unit/memory/test_intelligence_pre_store_filter.py @ continuum 2.1.0 (fa2f7de)
// pre_store_filter guards every write IntelligentMemoryClient makes: the fact write, one per
// extracted entity, and the user-profile update. Secrets, names and profiles are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { IntelligenceLlm, PreStoreFilter } from "../../../src/index.js";
import { runs } from "../client-helpers.js";
import { intelClient, kindOf, recordWrites } from "./intelligence-helpers.js";

// A secret the filter rejects: an SSN-shaped string.
const ssn = fc
  .tuple(
    fc.integer({ min: 100, max: 999 }),
    fc.integer({ min: 10, max: 99 }),
    fc.integer({ min: 1000, max: 9999 }),
  )
  .map(([a, b, c]) => `${a}-${b}-${c}`);
const name = fc.constantFrom("John", "Maria", "Acme", "Wei", "Ana");

/** Answers the entity prompt and the profile prompt; both leak the secret by default. */
function fakeLlm(secret: string, who: string, profile?: Record<string, unknown>): IntelligenceLlm {
  return {
    async chat(messages) {
      const prompt = messages[0]?.content ?? "";
      const body = prompt.includes("Extract named entities")
        ? { entities: [{ name: who, type: "person", attributes: { ssn: secret } }] }
        : (profile ?? { employer: `Acme, SSN ${secret}` });
      return { content: JSON.stringify(body) };
    },
  };
}

function client(llm: IntelligenceLlm) {
  const c = intelClient({
    enable_scoring: false,
    enable_entity_memory: true,
    enable_user_profiles: true,
  });
  c._getLlm = () => llm;
  c.getUserProfile = async () => null;
  return c;
}

const noSecret =
  (secret: string): PreStoreFilter =>
  (facts) =>
    facts.filter((f) => !f.includes(secret));

/** One add() with a generated secret and name; the set of write kinds it made. */
async function kinds(
  filter: (secret: string) => PreStoreFilter | null,
  check: (kinds: Set<string>, secret: string) => void,
) {
  await fc.assert(
    fc.asyncProperty(ssn, name, async (secret, who) => {
      const writes = recordWrites();
      await client(fakeLlm(secret, who)).add(`I'm ${who}`, {
        userId: "u1",
        preStoreFilter: filter(secret),
      });
      check(new Set(writes.map(kindOf)), secret);
    }),
    runs,
  );
}

describe("TestARejectedFactIsNotStoredByTheExtraWrites", () => {
  it("test_entity_carrying_a_rejected_fact_is_not_written", () =>
    kinds(noSecret, (k) => expect(k.has("entity")).toBe(false)));

  it("test_profile_carrying_a_rejected_fact_is_not_written", () =>
    kinds(noSecret, (k) => expect(k.has("user_profile")).toBe(false)));

  it("test_a_filter_that_raises_writes_neither", () =>
    kinds(
      () => () => {
        throw new Error("classifier down");
      },
      (k) => expect([...k]).toEqual(["fact"]),
    ));

  it("test_a_rewritten_fact_counts_as_rejected", () =>
    kinds(
      (secret) => (facts) => facts.map((f) => f.replace(secret, "***")),
      (k) => expect([...k]).toEqual(["fact"]),
    ));
});

describe("TestTheFilterIsForwardedToEveryWrite", () => {
  it("test_every_write_receives_the_filter", async () => {
    await fc.assert(
      fc.asyncProperty(ssn, name, async (secret, who) => {
        const writes = recordWrites();
        const allowAll: PreStoreFilter = (facts) => facts;
        await client(fakeLlm(secret, who)).add(`I'm ${who}`, {
          userId: "u1",
          preStoreFilter: allowAll,
        });
        expect(new Set(writes.map(kindOf))).toEqual(new Set(["fact", "entity", "user_profile"]));
        expect(writes.every((w) => w.options.preStoreFilter === allowAll)).toBe(true);
      }),
      runs,
    );
  });
});

describe("TestTheProfileCannotSmuggleUnseenKeys", () => {
  it("test_keys_outside_the_documented_set_are_not_stored", async () => {
    const extraKey = fc
      .string({ minLength: 1, maxLength: 10 })
      .filter(
        (k) =>
          ![
            "preferences",
            "employer",
            "expertise_level",
            "communication_style",
            "last_topics",
          ].includes(k),
      );
    await fc.assert(
      fc.asyncProperty(ssn, name, extraKey, async (secret, who, key) => {
        const writes = recordWrites();
        const llm = fakeLlm(secret, who, { employer: "Acme", [key]: secret });
        await client(llm).add(`I'm ${who}`, { userId: "u1", preStoreFilter: noSecret(secret) });

        const profile = writes.filter((w) => kindOf(w) === "user_profile");
        expect(profile.length).toBeGreaterThan(0); // an allowed profile update is still written
        const meta = profile[0]?.options.metadata as Record<string, string>;
        expect(Object.keys(JSON.parse(meta.profile_json as string))).toEqual(["employer"]);
      }),
      runs,
    );
  });
});

describe("TestWhatMustNotChange", () => {
  it("test_without_a_filter_all_three_writes_happen", () =>
    kinds(
      () => null,
      (k) => expect(k).toEqual(new Set(["fact", "entity", "user_profile"])),
    ));

  it("test_an_allowed_entity_and_profile_are_written", async () => {
    await fc.assert(
      fc.asyncProperty(ssn, name, async (secret, who) => {
        const writes = recordWrites();
        await client(fakeLlm(secret, who, { employer: "Acme" })).add(`I'm ${who}`, {
          userId: "u1",
          preStoreFilter: (f) => f,
        });
        expect(new Set(writes.map(kindOf))).toEqual(new Set(["fact", "entity", "user_profile"]));
      }),
      runs,
    );
  });
});
