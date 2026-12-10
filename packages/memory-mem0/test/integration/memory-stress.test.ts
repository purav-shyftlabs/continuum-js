// Ported from tests/integration/test_memory_stress.py @ continuum 2.1.0 (fa2f7de)
// Bulk and concurrent memory operations and latency budgets against a real mem0 + Qdrant +
// LLM/embedder. Skips when the MemoryClient is not enabled.
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect } from "vitest";
import { memoryTest as it, text, uid } from "./live-memory.js";

const _uid = (): string => uid("stress");
const seconds = (start: number): number => (performance.now() - start) / 1000;

describe("TestBulkOperations", { timeout: 1_800_000 }, () => {
  it("test_add_20_memories_single_user", async ({ memoryClient }) => {
    const u = _uid();
    const start = performance.now();
    for (let i = 0; i < 20; i++) {
      const result = await memoryClient.add(
        `I visited city number ${i} on my travels, it was city_${i}.`,
        { userId: u },
      );
      expect(result.message).not.toBeNull();
    }
    const elapsed = seconds(start);
    expect((await memoryClient.getAll({ userId: u })).length).toBeGreaterThanOrEqual(5);
    expect(elapsed, `20 adds took ${elapsed.toFixed(1)}s — too slow`).toBeLessThan(300);
  });

  it("test_search_after_100_memories", async ({ memoryClient }) => {
    const u = _uid();
    const facts = [
      ...Array.from({ length: 40 }, (_, i) => `I own item number ${i} in my collection.`),
      ...Array.from({ length: 40 }, (_, i) => `My colleague number ${i} works in department ${i}.`),
      "I am allergic to shellfish.",
      "My emergency contact is Dr. Smith.",
      "I have a severe peanut allergy.",
      "I take daily medication for blood pressure.",
      ...Array.from({ length: 17 }, (_, i) => `I have book number ${i} on my shelf.`),
    ];
    for (const fact of facts) await memoryClient.add(fact, { userId: u });
    const result = await memoryClient.search("allergies or medical conditions", {
      userId: u,
      limit: 5,
    });
    expect(result.totalResults).toBeGreaterThanOrEqual(1);
    expect(text(result)).toMatch(/allerg|peanut|medication/);
  });

  it("test_rapid_add_delete_cycle", async ({ memoryClient }) => {
    const u = _uid();
    for (let i = 0; i < 30; i++) {
      await memoryClient.add(`Temporary fact ${i}: I was at location_${i} today.`, { userId: u });
      const mems = await memoryClient.getAll({ userId: u });
      if (mems[0]) await memoryClient.delete(mems[0].id);
    }
    await memoryClient.getAll({ userId: u });
    expect(await memoryClient.search("location", { userId: u, limit: 5 })).toBeDefined();
  });
});

describe("TestConcurrentAccess", { timeout: 600_000 }, () => {
  it("test_10_users_add_simultaneously", async ({ memoryClient }) => {
    const users = Array.from({ length: 10 }, _uid);
    await Promise.all(
      users.map((u, i) => memoryClient.add(`My secret code is USERCODE_${i}_XYZ.`, { userId: u })),
    );
    for (const [i, u] of users.entries()) {
      const texts = text(await memoryClient.search("secret code", { userId: u, limit: 5 }), false);
      expect(texts, `User ${i} missing their own code`).toContain(`USERCODE_${i}_XYZ`);
      for (let j = 0; j < 10; j++) {
        if (j !== i) {
          expect(texts, `User ${i} can see user ${j}'s code — isolation broken!`).not.toContain(
            `USERCODE_${j}_XYZ`,
          );
        }
      }
    }
  });

  it("test_concurrent_search_5_users", async ({ memoryClient }) => {
    const users = Array.from({ length: 5 }, _uid);
    for (const [i, u] of users.entries()) {
      await memoryClient.add(`I exclusively use framework FRAMEWORK_${i} for all my projects.`, {
        userId: u,
      });
    }
    const results = await Promise.all(
      users.map((u) => memoryClient.search("framework preference", { userId: u, limit: 3 })),
    );
    for (const [i, result] of results.entries()) {
      expect(text(result, false), `User ${i} got wrong search results`).toContain(`FRAMEWORK_${i}`);
    }
  });

  it("test_concurrent_add_and_search_same_user", async ({ memoryClient }) => {
    const u = _uid();
    const addFacts = async () => {
      for (let i = 0; i < 10; i++) {
        await memoryClient.add(`Concurrent fact ${i}: I like activity_${i}.`, { userId: u });
      }
    };
    const searchFacts = async () => {
      for (let i = 0; i < 5; i++) {
        await memoryClient.search("activities I like", { userId: u, limit: 3 });
        await sleep(100);
      }
    };
    await Promise.all([addFacts(), searchFacts()]);
    expect(await memoryClient.getAll({ userId: u })).toBeDefined();
  });
});

describe("TestPerformanceBenchmarks", { timeout: 600_000 }, () => {
  it("test_search_latency_p95", async ({ memoryClient }) => {
    const u = _uid();
    for (let i = 0; i < 20; i++) {
      await memoryClient.add(`Performance test fact ${i}: I use tool_${i} daily.`, { userId: u });
    }
    const latencies: number[] = [];
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      await memoryClient.search("tools I use", { userId: u, limit: 5 });
      latencies.push(seconds(start));
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)] as number;
    expect(p95, `p95 search latency ${p95.toFixed(2)}s exceeds 5s threshold`).toBeLessThan(5);
  });

  it("test_add_latency_acceptable", async ({ memoryClient }) => {
    const start = performance.now();
    await memoryClient.add("Latency test: I prefer async programming.", { userId: _uid() });
    const elapsed = seconds(start);
    expect(elapsed, `Single add took ${elapsed.toFixed(2)}s — too slow`).toBeLessThan(10);
  });
});
