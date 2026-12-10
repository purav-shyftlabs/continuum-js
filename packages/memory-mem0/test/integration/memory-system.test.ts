// Ported from tests/integration/test_memory_system.py @ continuum 2.1.0 (fa2f7de)
// Long-term memory CRUD, user and agent isolation, search relevance, deduplication and edge cases
// against a real mem0 + Qdrant + LLM/embedder (settings). Skips when the MemoryClient is not
// enabled. The facts are the Python suite's: the assertions are about what the LLM extracts.
import { describe, expect } from "vitest";
import { memoryTest as it, text, uid } from "./live-memory.js";

const _uid = (): string => uid("memtest");

describe("TestMemoryCRUD", { timeout: 300_000 }, () => {
  it("test_add_and_search_memory", async ({ memoryClient }) => {
    const u = _uid();
    const result = await memoryClient.add("My favorite programming language is Python.", {
      userId: u,
    });
    expect(result.message).not.toBeNull();
    const search = await memoryClient.search("What programming language does the user prefer?", {
      userId: u,
      limit: 5,
    });
    expect(search.totalResults).toBeGreaterThanOrEqual(1);
    expect(search.results.some((r) => r.memory.toLowerCase().includes("python"))).toBe(true);
  });

  it("test_add_multiple_memories_and_search", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I work as a data scientist.", { userId: u });
    await memoryClient.add("I live in San Francisco.", { userId: u });
    await memoryClient.add("I have a golden retriever named Max.", { userId: u });
    const result = await memoryClient.search("What is the user's job?", { userId: u, limit: 3 });
    expect(result.totalResults).toBeGreaterThanOrEqual(1);
    expect(result.results[0]?.memory.toLowerCase()).toMatch(/data scientist|scientist/);
    const result2 = await memoryClient.search("Where does the user live?", {
      userId: u,
      limit: 3,
    });
    expect(result2.totalResults).toBeGreaterThanOrEqual(1);
    expect(result2.results[0]?.memory.toLowerCase()).toMatch(/san francisco|francisco/);
  });

  it("test_delete_specific_memory", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I hate broccoli.", { userId: u });
    const all = await memoryClient.getAll({ userId: u });
    expect(all.length).toBeGreaterThanOrEqual(1);
    const memId = (all[0] as { id: string }).id;
    expect(await memoryClient.delete(memId)).toBe(true);
    const remaining = await memoryClient.getAll({ userId: u });
    expect(remaining.map((m) => m.id)).not.toContain(memId);
  });

  it("test_delete_all_memories_for_user", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I enjoy mountain biking on weekends.", { userId: u });
    await memoryClient.add("My home address is 42 Oak Street.", { userId: u });
    expect((await memoryClient.getAll({ userId: u })).length).toBeGreaterThanOrEqual(1);
    expect(await memoryClient.deleteAll({ userId: u })).toBe(true);
    expect(await memoryClient.getAll({ userId: u })).toHaveLength(0);
  });

  it("test_get_all_memories", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I enjoy hiking.", { userId: u });
    await memoryClient.add("I drink coffee every morning.", { userId: u });
    const all = await memoryClient.getAll({ userId: u });
    expect(all.length).toBeGreaterThanOrEqual(2);
    const texts = all.map((m) => m.memory.toLowerCase());
    expect(texts.some((t) => t.includes("hik"))).toBe(true);
    expect(texts.some((t) => t.includes("coffee"))).toBe(true);
  });
});

describe("TestUserIsolation", { timeout: 300_000 }, () => {
  it("test_users_cannot_see_each_others_memories", async ({ memoryClient }) => {
    const [a, b] = [_uid(), _uid()];
    await memoryClient.add("I am allergic to peanuts.", { userId: a });
    await memoryClient.add("I love skiing.", { userId: b });
    const aText = text(await memoryClient.search("allergies", { userId: a, limit: 5 }));
    expect(aText).toContain("peanut");
    expect(aText).not.toContain("ski");
    const bText = text(await memoryClient.search("hobbies", { userId: b, limit: 5 }));
    expect(bText).toContain("ski");
    expect(bText).not.toContain("peanut");
  });

  it("test_delete_one_user_preserves_other", async ({ memoryClient }) => {
    const [a, b] = [_uid(), _uid()];
    await memoryClient.add("User A has a cat.", { userId: a });
    await memoryClient.add("User B has a dog.", { userId: b });
    await memoryClient.deleteAll({ userId: a });
    const bMems = await memoryClient.getAll({ userId: b });
    expect(bMems.length).toBeGreaterThanOrEqual(1);
    expect(bMems.some((m) => m.memory.toLowerCase().includes("dog"))).toBe(true);
    await memoryClient.deleteAll({ userId: b });
  });
});

describe("TestAgentIsolation", { timeout: 300_000 }, () => {
  it("test_agent_scoped_memories_are_isolated", async ({ memoryClient }) => {
    const u = _uid();
    const [aidA, aidB] = [uid("agent-a", 6), uid("agent-b", 6)];
    await memoryClient.add("The refund policy is 30 days.", { userId: u, agentId: aidA });
    await memoryClient.add("The server is hosted on AWS us-east-1.", { userId: u, agentId: aidB });
    const result = await memoryClient.search("policy or server", { userId: u, limit: 5 });
    expect(result.totalResults).toBeGreaterThanOrEqual(2);
    const all = text(result);
    expect(all).toMatch(/refund|30/);
    expect(all).toMatch(/aws|us-east/);
    await memoryClient.deleteAll({ userId: u });
  });
});

describe("TestSearchRelevance", { timeout: 300_000 }, () => {
  it("test_relevant_memory_ranks_higher", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I am a vegetarian and don't eat meat.", { userId: u });
    await memoryClient.add("I work at Google as a software engineer.", { userId: u });
    await memoryClient.add("My birthday is on March 15th.", { userId: u });
    const result = await memoryClient.search("dietary preferences", { userId: u, limit: 3 });
    expect(result.totalResults).toBeGreaterThanOrEqual(1);
    expect(result.results[0]?.memory.toLowerCase()).toMatch(/vegetarian|meat/);
  });

  it("test_search_with_no_relevant_results", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I drive a Tesla Model 3.", { userId: u });
    const result = await memoryClient.search("quantum entanglement theory", {
      userId: u,
      limit: 5,
    });
    if ((result.totalResults ?? 0) > 0) expect(result.results[0]?.score).not.toBeNull();
  });

  it("test_search_limit_respected", async ({ memoryClient }) => {
    const u = _uid();
    for (let i = 0; i < 5; i++) {
      await memoryClient.add(`Fact number ${i}: I have item ${i}.`, { userId: u });
    }
    const result = await memoryClient.search("facts about items", { userId: u, limit: 2 });
    expect(result.results.length).toBeLessThanOrEqual(2);
  });
});

describe("TestMemoryUpdateAndDedup", { timeout: 300_000 }, () => {
  it("test_contradicting_facts_handled", async ({ memoryClient }) => {
    const u = _uid();
    expect(
      (await memoryClient.add("My favorite color is blue.", { userId: u })).message,
    ).not.toBeNull();
    expect(
      (await memoryClient.add("My favorite color is now red.", { userId: u })).message,
    ).not.toBeNull();
    const all = await memoryClient.getAll({ userId: u });
    if (all.length > 0) expect(text(all)).toMatch(/red|blue|color/);
  });

  it("test_duplicate_facts_consolidated", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I live in Tokyo, Japan.", { userId: u });
    await memoryClient.add("I live in Tokyo, Japan.", { userId: u });
    const all = await memoryClient.getAll({ userId: u });
    expect(all.filter((m) => m.memory.toLowerCase().includes("tokyo")).length).toBeLessThanOrEqual(
      2,
    );
  });
});

describe("TestMemoryEdgeCases", { timeout: 300_000 }, () => {
  it("test_search_empty_user_returns_empty", async ({ memoryClient }) => {
    const result = await memoryClient.search("anything", { userId: _uid(), limit: 5 });
    expect(result.totalResults).toBe(0);
    expect(result.results).toHaveLength(0);
  });

  it("test_add_long_text_memory", async ({ memoryClient }) => {
    const u = _uid();
    const longText =
      "The user has extensive experience in machine learning, natural language processing, computer vision, and robotics. They have published papers on transformer architectures, reinforcement learning, and multi-modal AI systems. ".repeat(
        3,
      );
    expect((await memoryClient.add(longText, { userId: u })).message).not.toBeNull();
    const sr = await memoryClient.search("machine learning experience", { userId: u, limit: 3 });
    expect(sr.totalResults).toBeGreaterThanOrEqual(1);
  });

  it("test_add_list_of_messages", async ({ memoryClient }) => {
    const u = _uid();
    const messages = [
      { role: "user", content: "My phone number is 555-0123." },
      { role: "assistant", content: "Got it, I'll remember your phone number." },
    ];
    expect((await memoryClient.add(messages, { userId: u })).message).not.toBeNull();
    const sr = await memoryClient.search("phone number", { userId: u, limit: 3 });
    expect(sr.totalResults).toBeGreaterThanOrEqual(1);
    expect(text(sr)).toMatch(/555|phone/);
  });

  it("test_unicode_memory_storage", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("ユーザーは日本語を話します。(User speaks Japanese)", { userId: u });
    const sr = await memoryClient.search("language spoken", { userId: u, limit: 3 });
    expect(sr.totalResults).toBeGreaterThanOrEqual(1);
    const all = text(sr, false);
    expect(all.toLowerCase().includes("japanese") || all.includes("日本語")).toBe(true);
  });
});
