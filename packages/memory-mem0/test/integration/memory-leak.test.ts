// Ported from tests/integration/test_memory_leak.py @ continuum 2.1.0 (fa2f7de)
// Cleanup correctness, growth stability and concurrent cleanup against a real mem0 + Qdrant +
// LLM/embedder. Skips when the MemoryClient is not enabled.
import { describe, expect } from "vitest";
import { memoryTest as it, uid } from "./live-memory.js";

const _uid = (): string => uid("leak");

describe("TestCleanupCorrectness", { timeout: 600_000 }, () => {
  it("test_delete_all_leaves_no_orphans", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I work as a pilot.", { userId: u });
    await memoryClient.add("I live in Berlin.", { userId: u });
    await memoryClient.add("I speak three languages.", { userId: u });
    expect((await memoryClient.getAll({ userId: u })).length).toBeGreaterThanOrEqual(1);
    expect(await memoryClient.deleteAll({ userId: u })).toBe(true);
    expect(await memoryClient.getAll({ userId: u })).toHaveLength(0);
    const sr = await memoryClient.search("pilot or Berlin or languages", { userId: u, limit: 10 });
    expect(sr.totalResults).toBe(0);
  });

  it("test_delete_specific_memory_fully_removed", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("My credit card PIN is 1234.", { userId: u });
    const mems = await memoryClient.getAll({ userId: u });
    expect(mems.length).toBeGreaterThanOrEqual(1);
    const target = (mems[0] as { id: string }).id;
    await memoryClient.delete(target);
    expect((await memoryClient.getAll({ userId: u })).map((m) => m.id)).not.toContain(target);
    const sr = await memoryClient.search("credit card PIN", { userId: u, limit: 5 });
    expect(sr.results.map((r) => r.id)).not.toContain(target);
  });

  it("test_20_users_created_then_all_deleted", async ({ memoryClient }) => {
    const users = Array.from({ length: 20 }, _uid);
    for (const u of users) {
      await memoryClient.add(`Orphan test user ${u}: I have private data.`, { userId: u });
    }
    for (const u of users) await memoryClient.deleteAll({ userId: u });
    for (const u of users) {
      const remaining = await memoryClient.getAll({ userId: u });
      expect(remaining, `User ${u} still has memories after delete`).toHaveLength(0);
    }
  });
});

describe("TestGrowthStability", { timeout: 900_000 }, () => {
  it("test_same_fact_added_10_times_no_unbounded_growth", async ({ memoryClient }) => {
    const u = _uid();
    for (let i = 0; i < 10; i++)
      await memoryClient.add("I am the CEO of my company.", { userId: u });
    const ceo = (await memoryClient.getAll({ userId: u })).filter((m) =>
      /ceo|company/.test(m.memory.toLowerCase()),
    );
    expect(ceo.length, "Expected deduplication").toBeLessThanOrEqual(3);
  });

  it("test_add_delete_cycle_count_stable", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I enjoy reading books.", { userId: u });
    await memoryClient.add("I play chess on weekends.", { userId: u });
    const baseline = new Set((await memoryClient.getAll({ userId: u })).map((m) => m.id));
    for (let i = 0; i < 20; i++) {
      await memoryClient.add(`Temporary note ${i}: I visited location_${i} today.`, { userId: u });
      for (const m of await memoryClient.getAll({ userId: u })) {
        if (!baseline.has(m.id)) await memoryClient.delete(m.id);
      }
    }
    const final = await memoryClient.getAll({ userId: u });
    expect(final.length).toBeLessThanOrEqual(baseline.size + 3);
  });

  it("test_update_cycle_no_duplication", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("My favorite sport is tennis.", { userId: u });
    const mems = await memoryClient.getAll({ userId: u });
    expect(mems.length).toBeGreaterThanOrEqual(1);
    const memId = (mems[0] as { id: string }).id;
    const sports = "tennis golf swimming cycling rowing running boxing climbing surfing skiing";
    for (const sport of sports.split(" ")) {
      try {
        await memoryClient.update(memId, `My favorite sport is ${sport}.`);
      } catch {
        break; // mem0 may reject some updates — that's ok
      }
    }
    const sport = (await memoryClient.getAll({ userId: u })).filter((m) =>
      /sport|favorite/.test(m.memory.toLowerCase()),
    );
    expect(sport.length, "Update cycle created too many entries").toBeLessThanOrEqual(3);
  });
});

describe("TestConcurrentCleanup", { timeout: 600_000 }, () => {
  it("test_concurrent_delete_all_multiple_users", async ({ memoryClient }) => {
    const users = Array.from({ length: 10 }, _uid);
    for (const u of users) await memoryClient.add(`User ${u} has private data.`, { userId: u });
    await Promise.all(users.map((u) => memoryClient.deleteAll({ userId: u })));
    const checks = await Promise.all(users.map((u) => memoryClient.getAll({ userId: u })));
    for (const [i, remaining] of checks.entries()) {
      expect(remaining, `User ${users[i]} still has memories`).toHaveLength(0);
    }
  });

  it("test_add_then_immediate_delete_all", async ({ memoryClient }) => {
    const u = _uid();
    for (let i = 0; i < 10; i++)
      await memoryClient.add(`Fact ${i}: I have item_${i}.`, { userId: u });
    await memoryClient.deleteAll({ userId: u });
    expect(await memoryClient.getAll({ userId: u })).toHaveLength(0);
  });
});
