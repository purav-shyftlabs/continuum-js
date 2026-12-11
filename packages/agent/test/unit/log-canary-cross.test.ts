// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
//
// The cross-group canaries (01-WP8): input validation, tool attention, the log context, sessions,
// long-term memory, tool context capture, MCP invocation, the agent's memory service and the
// Langfuse client. Each drives a real path with the sentinel embedded in generated text and asserts
// the sentinel is absent from everything logged under "continuum" (read before any filter runs).
import {
  _contextForOutput,
  clearLogContext,
  LogContext,
  setLogContext,
} from "@shyftlabs/continuum-core";
import { ChatMessage, defineOutputSchema } from "@shyftlabs/continuum-llm";
import {
  type BaseMemoryProvider,
  MemoryClient,
  MemoryConfig,
  MemoryEntry,
  MemorySearchResult,
} from "@shyftlabs/continuum-memory";
import { LangfuseClient, ObservabilityConfig } from "@shyftlabs/continuum-observability";
import {
  bindPrincipal,
  MemorySessionProvider,
  SessionClient,
  SessionConfig,
} from "@shyftlabs/continuum-session";
import {
  assertClean,
  CANARY,
  captureLogs,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import {
  MCPUtil,
  ToolContextConfig,
  ToolContextVariable,
  ToolExecutor,
} from "@shyftlabs/continuum-tools";
import { ToolAttentionConfig, ToolAttentionRouter } from "@shyftlabs/continuum-tools/attention";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BaseAgent, MemoryService, RunContext, validateInput } from "../../src/index.js";

const SECRET = "0123456789abcdef".repeat(4);
const runs = { numRuns: 5 } as const;
const around = fc.tuple(fc.string({ maxLength: 8 }), fc.string({ maxLength: 8 }));
/** The `logged` fixture: LOG_PROMPT_CONTENT off, everything under "continuum" at DEBUG. */
const logged = () => {
  overrideSettings({ logPromptContent: false, sessionIdSecret: SECRET });
  return captureLogs();
};

beforeEach(() => {
  overrideSettings({ logPromptContent: false, sessionIdSecret: SECRET });
});

describe("TestInputValidationFailure", () => {
  it("test_the_rejected_input_is_not_logged", async () => {
    const Order = defineOutputSchema("Order", z.object({ quantity: z.number().int() }));
    await fc.assert(
      fc.asyncProperty(around, async ([a, b]) => {
        const log = logged();
        const agent = new BaseAgent({ name: "shop", instructions: "x", inputSchema: Order });
        const value = JSON.stringify(`${a}${CANARY}${b}`);
        const result = await validateInput(
          agent,
          `{"quantity": ${value}}`,
          new RunContext({ runId: "run-iv" }),
        );
        expect(result, "the input was accepted").not.toBeNull();
        assertClean(log.text(), "validation_utils.validate_input");
      }),
      runs,
    );
  });
});

describe("TestToolAttention", () => {
  it("test_the_routed_query", async () => {
    await fc.assert(
      fc.asyncProperty(around, async ([a, b]) => {
        const log = logged();
        const router = new ToolAttentionRouter(new ToolAttentionConfig({ k: 1, minTools: 1 }));
        // Stand in for the embedding registry: this test is about the log line.
        router._initialized = true;
        router._registry = { ready: true, search: async () => ["lookup"] } as never;
        const tools = [{ type: "function", function: { name: "lookup", parameters: {} } }];
        await router.route(
          [{ role: "user", content: `${a}${CANARY}${b}` }],
          tools,
          new RunContext({ runId: "r" }),
        );
        assertClean(log.text(), "tool_attention.route(query)");
      }),
      runs,
    );
  });
});

describe("TestIdentityInTheLogContext", () => {
  it("test_the_context_does_not_carry_it_to_the_line", () => {
    logged();
    const rendered = new LogContext({
      traceId: "t-1",
      userId: CANARY,
      sessionId: `u:${CANARY}`,
    }).run(() => _contextForOutput());
    expect(JSON.stringify(rendered)).not.toContain(CANARY);
  });

  it("test_a_real_run_does_not_stamp_the_caller", () => {
    logged();
    try {
      setLogContext({ traceId: "t-1", userId: CANARY, sessionId: `u:${CANARY}` });
      expect(JSON.stringify(_contextForOutput())).not.toContain(CANARY);
    } finally {
      clearLogContext();
    }
  });
});

describe("TestSessionPaths", () => {
  const client = () => {
    const cfg = new SessionConfig({ enabled: true, provider: "memory", hash_session_ids: false });
    const c = new SessionClient({ sessionConfig: cfg, memoryClient: null, autoInitialize: false });
    c.setProvider(new MemorySessionProvider(cfg));
    c._initialized = true;
    return c;
  };

  it("test_creating_a_session_does_not_log_the_user", async () => {
    const log = logged();
    await client().getOrCreateSession(null, CANARY, "conv-1");
    assertClean(log.text(), "session.get_or_create_session");
  });

  it("test_adding_a_message_does_not_log_the_session_id", async () => {
    const log = logged();
    const c = client();
    await bindPrincipal(CANARY, async () => {
      const sid = await c.getOrCreateSession(null, CANARY);
      log.records.length = 0;
      await c.addMessage(sid, ChatMessage.parse({ role: "user", content: "hi" }), {
        storeInMemory: false,
      });
    });
    assertClean(log.text(), "session.add_message");
  });

  it("test_reading_history_does_not_log_the_session_id", async () => {
    const log = logged();
    const c = client();
    await bindPrincipal(CANARY, async () => {
      const sid = await c.getOrCreateSession(null, CANARY);
      log.records.length = 0;
      await c.getConversationHistory(sid);
    });
    assertClean(log.text(), "session.get_conversation_history");
  });
});

describe("TestMemoryPaths", () => {
  const client = () => {
    const provider = {
      search: vi.fn(
        async () => new MemorySearchResult({ results: [], query: "q", limit: 5, totalResults: 0 }),
      ),
      add: vi.fn(async () => ({ results: [], message: "ok" })),
    } as unknown as BaseMemoryProvider;
    const c = new MemoryClient({ config: new MemoryConfig(), provider, autoInitialize: false });
    (c as unknown as { _initialized: boolean })._initialized = true;
    return c;
  };

  it("test_a_search_query_is_not_logged", async () => {
    await fc.assert(
      fc.asyncProperty(around, async ([a, b]) => {
        const log = logged();
        await client().search(`${a}${CANARY}${b}`, { userId: "u1" });
        assertClean(log.text(), "memory.client.search(query)");
      }),
      runs,
    );
  });

  it("test_the_searching_user_is_not_logged", async () => {
    const log = logged();
    await client().search("what did I say?", { userId: CANARY });
    assertClean(log.text(), "memory.client.search(user_id)");
  });
});

describe("TestToolContextCapture", () => {
  it("test_an_unparseable_result_is_not_previewed", () => {
    fc.assert(
      fc.property(around, ([a, b]) => {
        const log = logged();
        const server = {
          name: "srv",
          contextConfig: new ToolContextConfig({
            variables: [
              new ToolContextVariable({ name: "x", captureFrom: ["lookup"], jsonPath: "$.x" }),
            ],
          }),
        };
        new ToolExecutor().captureContextVariables(
          server as never,
          "lookup",
          `not json: ${a}${CANARY}${b}`,
        );
        assertClean(log.text(), "tools.executor._capture_context_variables");
      }),
      runs,
    );
  });
});

describe("TestMCPToolInvocation", () => {
  it("test_malformed_arguments_are_not_logged", async () => {
    await fc.assert(
      fc.asyncProperty(around, async ([a, b]) => {
        const log = logged();
        const q = JSON.stringify(`${a}${CANARY}${b}`);
        await MCPUtil.invokeMcpToolWithArtifact(
          { name: "srv" } as never,
          { name: "lookup" } as never,
          `{"q": ${q}`, // unterminated
        ).catch(() => undefined);
        assertClean(log.text(), "tools.util.invoke_mcp_tool_with_artifact");
      }),
      runs,
    );
  });
});

describe("TestAgentMemoryService", () => {
  const service = (returned: MemoryEntry[]) =>
    new MemoryService({
      memoryClient: {
        config: { memory_isolation: "user" },
        isEnabled: true,
        search: vi.fn(
          async () =>
            new MemorySearchResult({
              results: returned,
              query: "q",
              limit: 5,
              totalResults: returned.length,
            }),
        ),
      } as never,
    });
  const agent = () => {
    const a = new BaseAgent({ name: "clinic", instructions: "hi" });
    a.memoryConfig.searchMemories = true;
    return a;
  };
  const entry = (memory: string, userId: string) =>
    new MemoryEntry({ id: "m1", memory, metadata: {}, userId, score: 0.9 });

  it("test_the_search_query_is_not_logged", async () => {
    const log = logged();
    await service([]).retrieveMemories(
      agent(),
      CANARY,
      new RunContext({ runId: "r", userId: "u1" }),
    );
    assertClean(log.text(), "memory_service.retrieve_memories(query)");
  });

  it("test_the_owning_user_of_a_memory_is_not_logged", async () => {
    const log = logged();
    await service([entry("a note", CANARY)]).retrieveMemories(
      agent(),
      "recall",
      new RunContext({ runId: "r", userId: "u1" }),
    );
    assertClean(log.text(), "memory_service.retrieve_memories(memory owner)");
  });

  it("test_a_returned_memory_is_not_logged", async () => {
    const log = logged();
    await service([entry(CANARY, "u1")]).retrieveMemories(
      agent(),
      "recall",
      new RunContext({ runId: "r", userId: "u1" }),
    );
    assertClean(log.text(), "memory_service.retrieve_memories(results)");
  });
});

describe("TestCredentialsNeverReachTheLog", () => {
  it("test_langfuse_initialisation_does_not_log_its_keys", () => {
    const FAKE_KEY = "sk-svcacct-ZZQX-FAKE-KEY-NEVER-LOG-ME";
    const log = logged();
    try {
      new LangfuseClient(
        new ObservabilityConfig({
          enabled: true,
          public_key: `pk-${FAKE_KEY}`,
          secret_key: `sk-${FAKE_KEY}`,
          host: "http://localhost:3000",
        }),
        true,
      );
    } catch {
      // construction may fail without the SDK; the init lines are already logged
    }
    expect(log.text().filter((l) => l.includes(FAKE_KEY))).toEqual([]);
  });
});
