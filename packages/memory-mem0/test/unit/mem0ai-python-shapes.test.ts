// TS-only: The real mem0ai Memory behind Mem0Provider/MemoryClient behaves like Python mem0 1.0.x where
// callers can see it: update(metadata) replaces the payload (so markReviewed clears the taint),
// history rows and add results carry Python's keys, the pre_store_filter sees only facts (never
// mem0ai's entity names), and role/actor_id are not user metadata.
import { MemoryClient } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadMem0Memory, type Mem0Provider } from "../../src/index.js";
import { normalizeTimestampPayloads } from "../../src/timestamp-payload.js";
import { makeProvider } from "./fakes.js";
import { realConfig, realMemory, sqliteLoads } from "./real-memory.js";

const Memory = loadMem0Memory();

const withHistory = { ...realConfig, disableHistory: false, historyDbPath: ":memory:" };

/** A Mem0Provider whose mem0 Memory is the real (gated, in-process) one. */
function realProvider(extracted: string[] = [], seen: unknown[] = []): Mem0Provider {
  const { provider } = makeProvider();
  const memory = realMemory(extracted, seen, withHistory);
  normalizeTimestampPayloads(memory);
  (provider as unknown as { _memory: unknown })._memory = memory;
  return provider;
}

const clientOver = (provider: Mem0Provider): MemoryClient => {
  const client = new MemoryClient({ autoInitialize: false });
  Object.assign(client, { _provider: provider, _initialized: true });
  return client;
};

const label = fc.stringMatching(/^[a-z]{1,8}$/);
const word = fc.stringMatching(/^[a-z]{3,8}$/);

describe.skipIf(!Memory || !sqliteLoads())("mem0ai behind the provider, in Python's shapes", () => {
  it("markReviewed drops _data_labels: only the review record and user metadata remain", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(label, { minLength: 1, maxLength: 3 }),
        word,
        word,
        async (labels, text, extra) => {
          const provider = realProvider();
          const client = clientOver(provider);
          const added = await provider.add(`tainted ${text}`, {
            userId: "u1",
            infer: false,
            metadata: { _data_labels: labels, keep: extra },
          });
          const id = added.results[0]?.id as string;
          await client.markReviewed(id, { reviewer: "staff-2" });
          const row = await provider.get(id);
          expect(row?.memory).toBe(`tainted ${text}`);
          expect(row?.userId).toBe("u1");
          expect(Object.keys(row?.metadata ?? {}).toSorted()).toEqual(["_reviewed", "keep"]);
          expect(row?.metadata._reviewed).toMatchObject({
            by: "staff-2",
            cleared: labels.toSorted(),
          });
        },
      ),
      { numRuns: 10 },
    );
  });

  it("update without metadata keeps the row's metadata", async () => {
    const provider = realProvider();
    const added = await provider.add("first", {
      userId: "u1",
      infer: false,
      metadata: { _data_labels: ["external"] },
    });
    const id = added.results[0]?.id as string;
    await provider.update(id, "second");
    expect((await provider.get(id))?.metadata).toEqual({ _data_labels: ["external"] });
  });

  it("history: Python keys, boolean is_deleted, oldest first; add results carry event", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(word, { minLength: 2, maxLength: 4 }), async (texts) => {
        const provider = realProvider();
        const [first, ...rest] = texts as [string, ...string[]];
        const added = await provider.add(first, { userId: "u1", infer: false });
        expect(added.results).toEqual([{ id: expect.any(String), memory: first, event: "ADD" }]);
        const id = added.results[0]?.id as string;
        for (const t of rest) await provider.update(id, t);
        const history = await provider.history(id);
        expect(history.map((h) => h.event)).toEqual(["ADD", ...rest.map(() => "UPDATE")]);
        expect(history.map((h) => h.new_memory)).toEqual(texts);
        expect(history.map((h) => h.old_memory)).toEqual([null, ...texts.slice(0, -1)]);
        for (const h of history) {
          expect(Object.keys(h).toSorted()).toEqual(
            [
              "id",
              "memory_id",
              "old_memory",
              "new_memory",
              "event",
              "created_at",
              "updated_at",
              "is_deleted",
              "actor_id",
              "role",
            ].toSorted(),
          );
          expect(h.is_deleted).toBe(false);
        }
      }),
      { numRuns: 5 },
    );
  });

  it("pre_store_filter sees only the extracted facts, never mem0ai's entity names", async () => {
    const facts = ["User plays the cello every Sunday.", "User is allergic to peanuts."];
    const provider = realProvider(facts);
    const asked: string[] = [];
    const result = await provider.add([{ role: "user", content: "cello and peanuts" }], {
      userId: "u1",
      preStoreFilter: (fs) => {
        asked.push(...fs);
        return fs.filter((f) => f !== facts[1]);
      },
    });
    expect(asked.toSorted()).toEqual(facts.toSorted());
    expect(result.suppressed).toEqual([facts[1]]);
    expect((await provider.getAll({ userId: "u1" })).map((e) => e.memory)).toEqual([facts[0]]);
  });

  it("role and actor_id in a (Python-written) payload are not user metadata", async () => {
    const provider = realProvider();
    const added = await provider.add("hello", {
      userId: "u1",
      infer: false,
      metadata: { role: "user", actor_id: "a1", topic: "x" },
    });
    const id = added.results[0]?.id as string;
    expect((await provider.get(id))?.metadata).toEqual({ topic: "x" });
  });
});
