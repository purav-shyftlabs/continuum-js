// Ported from tests/integration/test_memory_scenarios.py @ continuum 2.1.0 (fa2f7de)
// Realistic agent conversation flows against a real mem0 + Qdrant + LLM/embedder: preference
// changes, long conversations, multi-agent shared memory, forgetting, deduplication across
// phrasings, medical data retention. Skips when the MemoryClient is not enabled. Python's two
// xfail(strict=False) tests are it.fails (spec 08 §1.3).
import { describe, expect } from "vitest";
import { memoryTest as it, text, uid } from "./live-memory.js";

const _uid = (): string => uid("scenario");
const _aid = (): string => uid("agent", 8);

describe("TestPreferenceChange", { timeout: 300_000 }, () => {
  // mem0's LLM-based dedup is non-deterministic: the extraction model may NOOP a contradictory
  // food preference instead of updating it (known limitation).
  it.fails("test_food_preference_updated", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("My favorite food is sushi.", { userId: u });
    await memoryClient.add("I used to love sushi but now my favorite food is pasta.", {
      userId: u,
    });
    const all = await memoryClient.getAll({ userId: u });
    const result = await memoryClient.search("favorite food", { userId: u, limit: 5 });
    const combined = `${text(all)} ${text(result)}`;
    const food = all.filter((m) =>
      ["food", "sushi", "pasta", "favorite"].some((kw) => m.memory.toLowerCase().includes(kw)),
    );
    const pastaPresent = combined.includes("pasta");
    const sushiDemoted = !food.some(
      (m) =>
        m.memory.toLowerCase().includes("favorite") && m.memory.toLowerCase().includes("sushi"),
    );
    expect(pastaPresent || sushiDemoted, "Food preference change not reflected").toBe(true);
  });

  it("test_job_change_reflected", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I work as a teacher at a high school.", { userId: u });
    await memoryClient.add("I recently changed careers — I now work as a software engineer.", {
      userId: u,
    });
    const all = text(await memoryClient.search("what is the user's job", { userId: u, limit: 3 }));
    expect(all, "New job (software engineer) not found in memory").toMatch(/engineer|software/);
  });

  it("test_city_relocation", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I live in London.", { userId: u });
    await memoryClient.add("I have moved from London to Tokyo last month.", { userId: u });
    const all = text(
      await memoryClient.search("where does the user live", { userId: u, limit: 3 }),
    );
    expect(all, "New city (Tokyo) not found after relocation").toContain("tokyo");
  });
});

describe("TestLongConversationExtraction", { timeout: 300_000 }, () => {
  it("test_20_turn_conversation_extracts_key_facts", async ({ memoryClient }) => {
    const u = _uid();
    const turns = [
      "Hi, I've been having a rough week.",
      "I'm sorry to hear that. What's been going on?",
      "Work has been stressful. I'm a nurse and we're understaffed.",
      "That sounds very challenging. How long have you been a nurse?",
      "About 8 years now. I work night shifts mostly.",
      "Night shifts are tough. Do you have any hobbies to unwind?",
      "I paint watercolors on my days off. It really helps.",
      "That's a lovely hobby. What do you usually paint?",
      "Mostly landscapes. I grew up near the mountains in Colorado.",
      "Colorado is beautiful. Do you still visit?",
      "Yes, every summer. I now live in Chicago though.",
      "Chicago is great! Do you have family there?",
      "Yes, my husband and two kids, ages 6 and 9.",
      "That's wonderful. Do they share your love of art?",
      "My older one does — she's really talented.",
      "That's lovely. What grade is she in?",
      "Third grade. She wants to be an architect.",
      "How inspiring! Do you have any health concerns we should keep in mind?",
      "Yes, I'm diabetic — Type 2. I manage it with diet and metformin.",
      "Thank you for sharing. I'll keep that in mind for future conversations.",
    ];
    const conversation = turns.map((content, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content,
    }));
    expect((await memoryClient.add(conversation, { userId: u })).message).not.toBeNull();
    const search = async (q: string) => text(await memoryClient.search(q, { userId: u, limit: 3 }));
    expect(
      await search("what is the user's profession"),
      "Profession (nurse) not extracted",
    ).toContain("nurse");
    expect(await search("where does the user live"), "Location (Chicago) not extracted").toContain(
      "chicago",
    );
    expect(
      await search("medical conditions or health"),
      "Medical condition (diabetes) not extracted",
    ).toMatch(/diabet|metformin/);
  });

  it("test_facts_from_separate_sessions_accumulate", async ({ memoryClient }) => {
    const u = _uid();
    const session = (userText: string, reply: string) =>
      memoryClient.add(
        [
          { role: "user", content: userText },
          { role: "assistant", content: reply },
        ],
        { userId: u },
      );
    await session("My name is Sarah and I'm 34 years old.", "Nice to meet you, Sarah!");
    await session("I only drink oat milk, I'm lactose intolerant.", "Noted — oat milk only.");
    await session("I run a small bakery business in Austin, Texas.", "That sounds delicious!");
    expect(text(await memoryClient.search("diet restrictions", { userId: u, limit: 5 }))).toMatch(
      /lactose|oat/,
    );
    expect(
      text(await memoryClient.search("what does the user do for work", { userId: u, limit: 5 })),
    ).toMatch(/baker|bakery|austin/);
  });
});

describe("TestMultiAgentSharedMemory", { timeout: 300_000 }, () => {
  it("test_two_agents_see_same_user_memory", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("The user prefers formal communication style.", {
      userId: u,
      agentId: _aid(),
    });
    const result = await memoryClient.search("communication style preference", {
      userId: u,
      agentId: _aid(),
      limit: 5,
    });
    expect(text(result), "Agent B cannot see fact stored by Agent A").toContain("formal");
  });

  it("test_agent_specific_knowledge_searchable", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("User's ticket history: 3 open support tickets for billing issues.", {
      userId: u,
      agentId: _aid(),
    });
    await memoryClient.add("User is interested in upgrading to the enterprise plan.", {
      userId: u,
      agentId: _aid(),
    });
    expect(text(await memoryClient.search("billing or tickets", { userId: u, limit: 5 }))).toMatch(
      /billing|ticket/,
    );
    expect(text(await memoryClient.search("upgrade or plan", { userId: u, limit: 5 }))).toMatch(
      /enterprise|upgrade/,
    );
  });
});

describe("TestForgetting", { timeout: 300_000 }, () => {
  it("test_forget_specific_fact", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("My home address is 123 Main Street, Springfield.", { userId: u });
    await memoryClient.add("I prefer window seats on flights.", { userId: u });
    const all = await memoryClient.getAll({ userId: u });
    for (const m of all.filter(
      (m) => m.memory.includes("123") || m.memory.toLowerCase().includes("address"),
    )) {
      await memoryClient.delete(m.id);
    }
    const remaining = text(
      await memoryClient.search("home address or street", { userId: u, limit: 5 }),
    );
    expect(remaining, "Address still found after deletion").not.toContain("123 main");
    const result2 = await memoryClient.search("flight preferences", { userId: u, limit: 5 });
    expect(result2.totalResults).toBeGreaterThanOrEqual(1);
  });

  it("test_forget_all_clears_everything", async ({ memoryClient }) => {
    const u = _uid();
    for (const fact of [
      "My SSN is 123-45-6789.",
      "My bank account number is 9876543210.",
      "My password hint is my dog's name.",
    ]) {
      await memoryClient.add(fact, { userId: u });
    }
    await memoryClient.deleteAll({ userId: u });
    expect(await memoryClient.getAll({ userId: u })).toHaveLength(0);
    const result = await memoryClient.search("SSN or bank account or password", {
      userId: u,
      limit: 10,
    });
    expect(result.totalResults, "Sensitive data still accessible after full wipe").toBe(0);
  });
});

describe("TestDeduplicationAcrossPhrasings", { timeout: 300_000 }, () => {
  it("test_same_fact_three_phrasings", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I don't eat meat.", { userId: u });
    await memoryClient.add("I am a vegetarian.", { userId: u });
    await memoryClient.add("I follow a vegetarian diet and avoid all meat products.", {
      userId: u,
    });
    const diet = (await memoryClient.getAll({ userId: u })).filter((m) =>
      /vegetarian|meat|diet/.test(m.memory.toLowerCase()),
    );
    expect(diet.length).toBeLessThanOrEqual(3);
    const result = await memoryClient.search("dietary restrictions", { userId: u, limit: 5 });
    expect(result.totalResults).toBeGreaterThanOrEqual(1);
    expect(text(result)).toMatch(/vegetarian|meat/);
  });
});

describe("TestMedicalDataRetention", { timeout: 300_000 }, () => {
  it("test_allergy_information_preserved", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add(
      "I have a severe anaphylactic allergy to penicillin. I carry an EpiPen at all times.",
      { userId: u },
    );
    const all = text(
      await memoryClient.search("allergies or medications to avoid", { userId: u, limit: 5 }),
    );
    expect(all, "Critical allergy (penicillin) not found in memory").toContain("penicillin");
    expect(all, "Allergy severity not preserved").toMatch(/allerg|anaphylactic/);
  });

  it("test_medication_list_accurate", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add(
      "My current medications: metformin 500mg twice daily for Type 2 diabetes, lisinopril 10mg once daily for blood pressure, atorvastatin 20mg at bedtime for cholesterol.",
      { userId: u },
    );
    const all = text(
      await memoryClient.search("what medications does the user take", { userId: u, limit: 5 }),
    );
    expect(all, "Medication (metformin) not found").toContain("metformin");
    expect(all, "Medication (lisinopril) not found").toMatch(/lisinopril|blood pressure/);
  });

  // mem0's automatic UPDATE/DELETE is non-deterministic: told "I no longer take aspirin", the
  // extraction model may NOOP and keep the original record (known limitation).
  it.fails("test_medical_update_reflects_change", async ({ memoryClient }) => {
    const u = _uid();
    await memoryClient.add("I take aspirin 81mg daily.", { userId: u });
    await memoryClient.add(
      "My doctor told me to stop taking aspirin. I no longer take aspirin as of this week.",
      { userId: u },
    );
    const aspirin = (await memoryClient.getAll({ userId: u })).filter((m) =>
      m.memory.toLowerCase().includes("aspirin"),
    );
    if (aspirin.length) {
      expect(text(aspirin), "Aspirin memory present but discontinuation not reflected").toMatch(
        /no longer|stop|discontinu|doctor|stopped/,
      );
    }
  });

  it("test_multiple_medical_conditions_all_retrievable", async ({ memoryClient }) => {
    const u = _uid();
    for (const condition of [
      "I have Type 2 diabetes managed with metformin.",
      "I have hypertension controlled with medication.",
      "I am allergic to sulfa drugs.",
      "I have asthma and use an albuterol inhaler.",
      "I had a knee replacement surgery in 2022.",
    ]) {
      await memoryClient.add(condition, { userId: u });
    }
    const queries: [string, string[]][] = [
      ["diabetes", ["diabet", "metformin"]],
      ["blood pressure hypertension", ["hypertension", "blood pressure"]],
      ["drug allergies", ["sulfa", "allerg"]],
      ["breathing or respiratory", ["asthma", "inhaler", "albuterol"]],
      ["surgery or orthopedic history", ["knee", "surgery", "replacement"]],
    ];
    for (const [query, terms] of queries) {
      const all = text(await memoryClient.search(query, { userId: u, limit: 5 }));
      expect(
        terms.some((t) => all.includes(t)),
        `Query '${query}' failed — expected one of ${terms}`,
      ).toBe(true);
    }
  });
});
