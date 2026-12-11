// Ported from tests/e2e/test_memory_modes.py @ continuum 2.1.0 (fa2f7de)
//
// Agent runs with memory disabled, long-term memory (mem0 + Qdrant), session history (Redis),
// user isolation, both combined, contradicting memories, a tool-using agent and an LLM judge.
// Live LLM, memory and session services from settings, as in Python; every test skips without an
// LLM key (`skip_if_no_api_key`) or on a credential error (`@skip_on_api_error`).
import "@shyftlabs/continuum-runtime"; // the global container
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-llm-anthropic/register";
import "@shyftlabs/continuum-memory-mem0"; // registers the "mem0" memory provider
import "@shyftlabs/continuum-session-redis"; // registers the "redis" session provider
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  BaseAgent,
  AgentMemoryScope as MemoryScope,
} from "@shyftlabs/continuum-agent";
import { EvalCase, EvaluatorAgent } from "@shyftlabs/continuum-evaluation";
import { MemoryClient } from "@shyftlabs/continuum-memory";
import { bindPrincipal, SessionClient } from "@shyftlabs/continuum-session";
import { fakeMcpServer, hasLlmKey, skipOnApiError, test } from "@shyftlabs/continuum-test-utils";
import { MCPUtil, ToolExecutor } from "@shyftlabs/continuum-tools";
import { describe, expect, type TestContext } from "vitest";

const hex = (n: number): string => randomUUID().replaceAll("-", "").slice(0, n);
const _uid = (): string => `e2e-mem-${hex(10)}`;

/** `skip_if_no_api_key()` then the body under `@skip_on_api_error`. */
const live = (skip: TestContext["skip"], fn: () => Promise<void>) => {
  if (!hasLlmKey()) skip("No LLM API key configured");
  return skipOnApiError(fn)({ skip } as unknown as TestContext);
};

/** Best-effort cleanup of memory for a user. */
async function cleanupMemory(userId: string): Promise<void> {
  try {
    await (await MemoryClient.create()).deleteAll({ userId });
  } catch {
    // best effort
  }
}

/** Best-effort cleanup of a session. */
async function cleanupSession(sessionId: string): Promise<void> {
  try {
    const client = new SessionClient();
    client.initialize();
    await client.deleteSession(sessionId);
  } catch {
    // best effort
  }
}

/** A long-term memory client with `facts` stored for `userId`, then mem0's settle delay. */
async function prestore(userId: string, ...facts: string[]): Promise<void> {
  const client = await MemoryClient.create();
  for (const fact of facts) await client.add(fact, { userId });
  await sleep(2000);
}

const searchOnly = (searchLimit = 5) =>
  new AgentMemoryConfig({
    searchMemories: true,
    storeMemories: false,
    searchScope: MemoryScope.USER,
    storeScope: MemoryScope.USER,
    searchLimit,
  });
const noMemory = () => new AgentMemoryConfig({ searchMemories: false, storeMemories: false });

const opts = { timeout: 300_000 };

describe("TestMemoryDisabled", opts, () => {
  test("test_no_memory_agent_forgets_everything", ({ skip }) =>
    live(skip, async () => {
      const agent = new BaseAgent({
        name: "forgetful-agent",
        instructions:
          "You are a helpful assistant. Be concise. If you don't know something, say 'I don't have that information'.",
        memoryConfig: noMemory(),
        config: new AgentConfig({ logToSession: false }),
      });
      const runner = new AgentRunner();
      const resp1 = await runner.run(agent, "My name is Alexandra and I'm 28 years old.");
      expect(resp1.status).toBe("success");
      const resp2 = await runner.run(agent, "What is my name and age?");
      expect(resp2.content).not.toBeNull();
      const content = (resp2.content as string).toLowerCase();
      expect(!content.includes("alexandra") || content.includes("don't")).toBe(true);
    }));
});

describe("TestLongTermMemory", opts, () => {
  test("test_agent_stores_and_recalls_fact", ({ skip }) =>
    live(skip, async () => {
      const u = _uid();
      await prestore(u, "My favorite movie is Inception directed by Christopher Nolan.");
      const agent = new BaseAgent({
        name: "memory-agent",
        instructions:
          "You are a helpful assistant with long-term memory. Use your memory to answer. Be concise.",
        memoryConfig: searchOnly(5),
        config: new AgentConfig({ logToSession: false }),
      });
      try {
        const resp = await new AgentRunner().run(agent, "What is my favorite movie?", {
          userId: u,
        });
        expect(resp.content?.toLowerCase()).toMatch(/inception|nolan/);
      } finally {
        await cleanupMemory(u);
      }
    }));

  test("test_agent_recalls_multiple_facts", ({ skip }) =>
    live(skip, async () => {
      const u = _uid();
      await prestore(
        u,
        "I'm allergic to shellfish.",
        "My birthday is December 25th.",
        "I work at SpaceX as a rocket engineer.",
      );
      const agent = new BaseAgent({
        name: "multi-fact-agent",
        instructions:
          "You are a personal assistant with long-term memory. Use your memory to answer questions. Be concise.",
        memoryConfig: searchOnly(10),
        config: new AgentConfig({ logToSession: false }),
      });
      const runner = new AgentRunner();
      try {
        const allergy = await runner.run(agent, "Do I have any food allergies?", { userId: u });
        expect(allergy.content?.toLowerCase()).toContain("shellfish");
        const job = await runner.run(agent, "Where do I work and what do I do?", { userId: u });
        expect(job.content?.toLowerCase()).toMatch(/spacex|rocket/);
      } finally {
        await cleanupMemory(u);
      }
    }));
});

describe("TestShortTermSessionMemory", opts, () => {
  test("test_agent_recalls_within_session", ({ skip }) =>
    live(skip, async () => {
      const agent = new BaseAgent({
        name: "session-memory-agent",
        instructions: "You are a helpful assistant. Be concise. Use session history.",
        memoryConfig: noMemory(),
        config: new AgentConfig({ logToSession: true, sessionHistoryTurns: 25 }),
      });
      const runner = new AgentRunner();
      // The verified caller, as an app binds it at its auth boundary (SESSION_REQUIRE_PRINCIPAL).
      await bindPrincipal("stm-user", async () => {
        const sessionClient = new SessionClient();
        sessionClient.initialize();
        const sid = await sessionClient.getOrCreateSession(`e2e-stm-${hex(8)}`, "stm-user");
        const run = (q: string) => runner.run(agent, q, { sessionId: sid, userId: "stm-user" });
        try {
          const resp1 = await run("My cat's name is Whiskers and she is 3 years old.");
          expect(resp1.status).toBe("success");
          expect((await run("What is my cat's name?")).content?.toLowerCase()).toContain(
            "whiskers",
          );
          expect((await run("How old is my cat?")).content).toContain("3");
        } finally {
          await cleanupSession(sid);
        }
      });
    }));

  test("test_session_history_turns_drops_old_messages", ({ skip }) =>
    live(skip, async () => {
      const agent = new BaseAgent({
        name: "limited-history-agent",
        instructions:
          "You are a helpful assistant. Be concise. If you don't know something, say 'I don't recall that'.",
        memoryConfig: noMemory(),
        // Very small history window — 2 turns = last 4 raw messages
        config: new AgentConfig({ logToSession: true, sessionHistoryTurns: 2 }),
      });
      const runner = new AgentRunner();
      await bindPrincipal("limit-user", async () => {
        const sessionClient = new SessionClient();
        sessionClient.initialize();
        const sid = await sessionClient.getOrCreateSession(`e2e-limit-${hex(8)}`, "limit-user");
        const run = (q: string) => runner.run(agent, q, { sessionId: sid, userId: "limit-user" });
        try {
          await run("My secret code is ALPHA-7.");
          await run("What is 2+2?");
          await run("Tell me a joke.");
          await run("What's the weather like?");
          await run("Name a famous scientist.");
          const resp = await run("What was my secret code from earlier?");
          // The key test: the system does not crash with a limited history.
          expect(resp.content?.length).toBeGreaterThan(0);
        } finally {
          await cleanupSession(sid);
        }
      });
    }));
});

describe("TestMemoryUserIsolationE2E", opts, () => {
  test("test_user_a_memories_not_visible_to_user_b", ({ skip }) =>
    live(skip, async () => {
      const [a, b] = [_uid(), _uid()];
      const agent = new BaseAgent({
        name: "isolated-mem-agent",
        instructions:
          "You are a helpful assistant with memory. Answer based on what you know about the user. If you don't know, say 'I don't have that information'.",
        memoryConfig: new AgentMemoryConfig({
          searchMemories: true,
          storeMemories: true,
          searchScope: MemoryScope.USER,
          storeScope: MemoryScope.USER,
          searchLimit: 5,
        }),
        config: new AgentConfig({ logToSession: false }),
      });
      const runner = new AgentRunner();
      try {
        await runner.run(agent, "My password hint is 'blue ocean'.", { userId: a });
        await sleep(2000);
        const respB = await runner.run(agent, "What is my password hint?", { userId: b });
        expect(respB.content?.toLowerCase()).not.toContain("blue ocean");
      } finally {
        await cleanupMemory(a);
        await cleanupMemory(b);
      }
    }));
});

describe("TestCombinedMemory", opts, () => {
  test("test_agent_uses_both_session_and_longterm", ({ skip }) =>
    live(skip, async () => {
      const u = _uid();
      await prestore(u, "User's favorite cuisine is Italian.");
      const agent = new BaseAgent({
        name: "combined-mem-agent",
        instructions:
          "You are a helpful assistant with both session history and long-term memory. Use all available context. Be concise.",
        memoryConfig: new AgentMemoryConfig({
          searchMemories: true,
          storeMemories: true,
          searchScope: MemoryScope.USER,
          storeScope: MemoryScope.USER,
          searchLimit: 5,
        }),
        config: new AgentConfig({ logToSession: true, sessionHistoryTurns: 10 }),
      });
      const runner = new AgentRunner();
      await bindPrincipal(u, async () => {
        const sessionClient = new SessionClient();
        sessionClient.initialize();
        const sid = await sessionClient.getOrCreateSession(`e2e-combined-${hex(8)}`, u);
        try {
          await runner.run(agent, "I'm planning a trip to Rome next month.", {
            sessionId: sid,
            userId: u,
          });
          const resp = await runner.run(
            agent,
            "Given what you know about me, suggest a dinner plan for my trip.",
            { sessionId: sid, userId: u },
          );
          const content = resp.content?.toLowerCase() ?? "";
          expect(content, "Expected references to Rome or Italian food").toMatch(
            /rome|italian|pasta|pizza/,
          );
        } finally {
          await cleanupMemory(u);
          await cleanupSession(sid);
        }
      });
    }));
});

describe("TestContradictingMemories", opts, () => {
  test("test_agent_handles_updated_preferences", ({ skip }) =>
    live(skip, async () => {
      const u = _uid();
      await prestore(
        u,
        "My favorite color is blue.",
        "I changed my mind — my favorite color is now green.",
      );
      const agent = new BaseAgent({
        name: "update-mem-agent",
        instructions:
          "You are a helpful assistant with memory. If you have conflicting information, prefer the most recent. Be concise.",
        memoryConfig: new AgentMemoryConfig({
          searchMemories: true,
          storeMemories: false,
          searchScope: MemoryScope.USER,
          searchLimit: 5,
        }),
        config: new AgentConfig({ logToSession: false }),
      });
      try {
        const resp = await new AgentRunner().run(agent, "What is my favorite color?", {
          userId: u,
        });
        expect(resp.content?.toLowerCase()).toMatch(/green|blue/);
      } finally {
        await cleanupMemory(u);
      }
    }));
});

describe("TestMemoryWithToolAgent", opts, () => {
  test("test_tool_agent_uses_prestored_memory", ({ skip }) =>
    live(skip, async () => {
      const u = _uid();
      await prestore(
        u,
        "The user is interested in buying a laptop.",
        "The user's budget is under $1000.",
      );
      const prices: Record<string, string> = {
        laptop: "$999",
        phone: "$699",
        headphones: "$199",
      };
      const lookupPrice = {
        name: "lookup_price",
        description: "Look up product price by name.",
        inputSchema: {
          type: "object",
          properties: { product: { type: "string" } },
          required: ["product"],
        },
      };
      const server = fakeMcpServer({
        name: "lookup-server",
        tools: [lookupPrice],
        call: (_name, args) => {
          const product = String(args.product ?? "unknown");
          const price = prices[product.toLowerCase()] ?? "$N/A";
          return { content: [{ type: "text", text: `${product}: ${price}` }], isError: false };
        },
      });
      await server.connect();
      const toolDefs = await MCPUtil.getFunctionTools(server as never);
      const executor = new ToolExecutor({ toolRegistry: new Map([[server as never, null]]) });
      await executor.initialize();
      const agent = new BaseAgent({
        name: "tool-memory-agent",
        instructions:
          "You are a shopping assistant with memory. Use the lookup_price tool when asked about prices. Use memory to personalize recommendations. Be concise.",
        tools: toolDefs,
        toolExecutor: executor,
        memoryConfig: new AgentMemoryConfig({
          searchMemories: true,
          storeMemories: false,
          searchScope: MemoryScope.USER,
          searchLimit: 5,
        }),
        config: new AgentConfig({ logToSession: false }),
      });
      try {
        const resp = await new AgentRunner({ toolExecutor: executor }).run(
          agent,
          "Check the laptop price and tell me if it fits my budget.",
          { userId: u },
        );
        expect(resp.status).toBe("success");
        expect(resp.content?.toLowerCase()).toMatch(/999|laptop/);
      } finally {
        await cleanupMemory(u);
      }
    }));
});

describe("TestMemoryEvaluation", opts, () => {
  test("test_memory_improves_response_quality", ({ skip }) =>
    live(skip, async () => {
      const u = _uid();
      await prestore(u, "The user is a vegetarian.", "The user is allergic to nuts.");
      const agentWithMem = new BaseAgent({
        name: "mem-eval-agent",
        instructions:
          "You are a personal chef assistant. Use what you know about the user's dietary restrictions. Be concise.",
        memoryConfig: new AgentMemoryConfig({
          searchMemories: true,
          storeMemories: false,
          searchScope: MemoryScope.USER,
          searchLimit: 5,
        }),
        config: new AgentConfig({ logToSession: false }),
      });
      try {
        const resp = await new AgentRunner().run(agentWithMem, "Suggest a dinner recipe for me.", {
          userId: u,
        });
        expect(resp.content).not.toBeNull();
        const evaluator = new EvaluatorAgent({
          name: "chef-judge",
          criteria: ["correctness"],
          passThreshold: 0.5,
          rubrics: {
            correctness:
              "The response should suggest a vegetarian recipe that does not contain nuts or meat. If it contains meat or nuts, score very low.",
          },
        });
        const evalCase = new EvalCase({
          input_text: "Suggest a dinner recipe for me.",
          expected_output:
            "A vegetarian recipe without nuts. For example: pasta with tomato sauce and vegetables.",
          context: ["User is a vegetarian.", "User is allergic to nuts."],
        });
        const result = await evaluator.evaluate(evalCase, resp.content as string);
        const score = result.scores[0] as { score: number; metadata: Record<string, unknown> };
        if (score.metadata.error === "json_parse_failure") skip("Evaluator LLM output truncated");
        expect(
          score.score,
          "Expected memory-enhanced response to score well",
        ).toBeGreaterThanOrEqual(0.3);
      } finally {
        await cleanupMemory(u);
      }
    }));
});
