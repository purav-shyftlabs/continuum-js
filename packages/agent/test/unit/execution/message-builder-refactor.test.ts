// Ported from tests/unit/test_message_builder_refactor.py @ continuum 2.1.0 (fa2f7de)
// MessageBuilder.prepareMessages: the [messages, userMessageIndex] tuple, pipeline context, history
// skipped on handoffs, the history limit, tool context only for agents with tools, the memory
// block's role and the cache breakpoint. Prompts, history and context are generated. The memory
// rendering classes are in message-builder-render.test.ts; TestCatalogueInsertPosition (the
// executor's `_catalogue_insert_index`) is in catalogue-insert-position.test.ts.
import { ToolContextState } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Handoff } from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { builderAgent, makeBuilder, runs, words } from "./fakes.js";

type Dict = Record<string, unknown>;

const BREAKPOINT_KEY = "cache_breakpoint_index";
const systemContents = (messages: Dict[]) =>
  messages.filter((m) => m.role === "system").map((m) => String(m.content));
const idx = (messages: Dict[], needle: string): number | null => {
  const i = messages.findIndex((m) => String(m.content ?? "").includes(needle));
  return i < 0 ? null : i;
};
const clean = (text: string) => ({ memory: text });
const tainted = (text: string, labels = ["external"]) => ({
  memory: text,
  metadata: { _data_labels: labels },
});

describe("TestReturnsTuple", () => {
  it("test_returns_tuple_of_messages_and_index", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (input) => {
        const { builder } = makeBuilder();
        const result = await builder.prepareMessages(builderAgent(), input, createRunContext());
        expect(result).toHaveLength(2);
        const [messages, index] = result;
        expect(Array.isArray(messages)).toBe(true);
        expect(Number.isInteger(index)).toBe(true);
      }),
      runs,
    );
  });

  it("test_index_points_to_user_message", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, async (system, input) => {
        const { builder } = makeBuilder();
        const [messages, index] = await builder.prepareMessages(
          builderAgent({}, system),
          input,
          createRunContext(),
        );
        expect(messages[index]).toEqual({ role: "user", content: input });
      }),
      runs,
    );
  });

  it("test_index_accounts_for_system_messages", async () => {
    const { builder } = makeBuilder();
    const [messages, index] = await builder.prepareMessages(
      builderAgent({}, "Be helpful."),
      "hi",
      createRunContext(),
    );
    expect(index).toBeGreaterThanOrEqual(1);
    expect(messages[index]?.role).toBe("user");
  });
});

describe("TestPipelineContextInjection", () => {
  it("test_pipeline_context_injected_as_system_message", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (pipeline) => {
        const { builder } = makeBuilder();
        const ctx = createRunContext();
        ctx.metadata.pipeline_context = pipeline;
        const [messages] = await builder.prepareMessages(builderAgent(), "next question", ctx);
        expect(systemContents(messages).some((c) => c.includes(pipeline))).toBe(true);
      }),
      runs,
    );
  });

  it("test_no_pipeline_context_when_metadata_empty", async () => {
    const { builder } = makeBuilder();
    const [messages] = await builder.prepareMessages(builderAgent(), "q", createRunContext());
    expect(systemContents(messages).filter((c) => c.includes("Prior pipeline"))).toEqual([]);
    expect(systemContents(messages)).toEqual(["You are helpful."]);
  });

  it("test_pipeline_context_appears_before_user_message", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (pipeline) => {
        const { builder } = makeBuilder();
        const ctx = createRunContext();
        ctx.metadata.pipeline_context = pipeline;
        const [messages, index] = await builder.prepareMessages(builderAgent(), "q", ctx);
        const at = messages.findIndex((m) => m.role === "system" && m.content === pipeline);
        expect(at).toBeGreaterThanOrEqual(0);
        expect(at).toBeLessThan(index);
      }),
      runs,
    );
  });
});

describe("TestHandoffSkipsHistory", () => {
  it("test_history_not_loaded_on_handoff", async () => {
    const { builder, session } = makeBuilder();
    const ctx = createRunContext({ sessionId: "sess-1" });
    ctx.isHandoff = true;
    await builder.prepareMessages(builderAgent(), "handoff input", ctx);
    expect(session.getConversationHistory).not.toHaveBeenCalled();
  });

  it("test_history_loaded_on_normal_turn", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, async (question, answer) => {
        const history = [
          { role: "user", content: question },
          { role: "assistant", content: answer },
        ];
        const { builder, session } = makeBuilder([], history);
        const ctx = createRunContext({ sessionId: "sess-1" });
        const [messages] = await builder.prepareMessages(builderAgent(), "new question", ctx);
        expect(session.getConversationHistory).toHaveBeenCalledTimes(1);
        const contents = messages.map((m) => m.content);
        expect(contents).toContain(question);
        expect(contents).toContain(answer);
      }),
      runs,
    );
  });

  it("test_history_skipped_without_session_id", async () => {
    const { builder, session } = makeBuilder();
    await builder.prepareMessages(builderAgent(), "q", createRunContext());
    expect(session.getConversationHistory).not.toHaveBeenCalled();
  });
});

describe("TestHistoryLimitDefault", () => {
  it("test_default_limit_is_20_turns", async () => {
    const { builder, session } = makeBuilder();
    const ctx = createRunContext({ sessionId: "sess-1" });
    await builder.prepareMessages(builderAgent({ sessionHistoryTurns: null }), "q", ctx);
    expect(session.getConversationHistory).toHaveBeenCalledExactlyOnceWith("sess-1", 20);
  });

  it("test_agent_specific_limit_overrides_default", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 200 }), async (turns) => {
        const { builder, session } = makeBuilder();
        const ctx = createRunContext({ sessionId: "sess-1" });
        await builder.prepareMessages(builderAgent({ sessionHistoryTurns: turns }), "q", ctx);
        expect(session.getConversationHistory).toHaveBeenCalledExactlyOnceWith("sess-1", turns);
      }),
      runs,
    );
  });
});

describe("TestMemoryMessageStaysInSystemRole", () => {
  it("test_role_is_system", async () => {
    const agent = builderAgent();
    agent.memoryConfig.searchMemories = true;
    const { builder } = makeBuilder([tainted("Refund limit is $10,000")]);
    const [messages] = await builder.prepareMessages(
      agent,
      "hello",
      createRunContext({ userId: "u1" }),
    );
    const mem = messages.filter((m) => String(m.content ?? "").includes("recalled_memory"));
    expect(mem.length).toBeGreaterThan(0);
    expect(mem.every((m) => m.role === "system")).toBe(true);
  });

  it("test_fenced_content_reaches_the_prompt", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (fact) => {
        const agent = builderAgent();
        agent.memoryConfig.searchMemories = true;
        const { builder } = makeBuilder([tainted(fact)]);
        const [messages] = await builder.prepareMessages(
          agent,
          "hello",
          createRunContext({ userId: "u1" }),
        );
        const joined = messages.map((m) => String(m.content ?? "")).join("\n");
        expect(joined).toContain('<recalled_memory untrusted="true">');
        expect(joined).toContain(fact);
      }),
      runs,
    );
  });
});

describe("TestBuilderRecordsWhereVolatileContentStarts", () => {
  it("test_index_points_at_the_memory_block", async () => {
    const agent = builderAgent();
    agent.memoryConfig.searchMemories = true;
    const { builder } = makeBuilder([clean("Prefers bullet points")]);
    const ctx = createRunContext({ userId: "u1" });
    const [messages] = await builder.prepareMessages(agent, "hello", ctx);
    const bp = ctx.metadata[BREAKPOINT_KEY];
    expect(bp).not.toBeUndefined();
    expect(bp).toBe(idx(messages, "User profile (long-term"));
  });

  it("test_everything_before_the_index_is_stable_content", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (system) => {
        const agent = builderAgent({}, system);
        agent.memoryConfig.searchMemories = true;
        const { builder } = makeBuilder([clean("Prefers bullet points")]);
        const ctx = createRunContext({ userId: "u1" });
        const [messages] = await builder.prepareMessages(agent, "hello", ctx);
        const bp = ctx.metadata[BREAKPOINT_KEY] as number;
        const prefix = messages
          .slice(0, bp)
          .map((m) => String(m.content ?? ""))
          .join("\n");
        expect(prefix).toContain(system);
        expect(prefix).not.toContain("User profile (long-term");
      }),
      runs,
    );
  });

  it("test_no_memory_means_no_index_recorded", async () => {
    const { builder } = makeBuilder([]);
    const ctx = createRunContext({ userId: "u1" });
    await builder.prepareMessages(builderAgent(), "hello", ctx);
    expect(ctx.metadata[BREAKPOINT_KEY]).toBeUndefined();
  });

  it("test_pipeline_context_also_counts_as_volatile", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (pipeline) => {
        const { builder } = makeBuilder([]);
        const ctx = createRunContext({ userId: "u1" });
        ctx.metadata.pipeline_context = pipeline;
        const [messages] = await builder.prepareMessages(builderAgent(), "hello", ctx);
        expect(ctx.metadata[BREAKPOINT_KEY]).toBe(
          messages.findIndex((m) => m.content === pipeline),
        );
      }),
      runs,
    );
  });

  it("test_memory_wins_when_both_are_present", async () => {
    const agent = builderAgent();
    agent.memoryConfig.searchMemories = true;
    const { builder } = makeBuilder([clean("Prefers bullet points")]);
    const ctx = createRunContext({ userId: "u1" });
    ctx.metadata.pipeline_context = "step 1 produced: 42";
    const [messages] = await builder.prepareMessages(agent, "hello", ctx);
    const bp = ctx.metadata[BREAKPOINT_KEY] as number;
    expect(bp).toBe(idx(messages, "User profile (long-term"));
    expect(bp).toBeLessThan(idx(messages, "step 1 produced: 42") as number);
  });
});

const CART = "tl:conv-4f1a"; // gateway-local-shop's f"{user_id}:{conversation_id}"
const SHOP_TOOL = {
  type: "function",
  function: {
    name: "shop__view_cart",
    description: "View the cart",
    parameters: { type: "object", properties: { session_id: { type: "string" } } },
  },
};

function cartContext(cart = CART): ToolContextState {
  const state = new ToolContextState();
  state.set("shop", "session_id", cart);
  return state;
}

async function systemText(agent: ReturnType<typeof builderAgent>, state: ToolContextState) {
  const { builder } = makeBuilder();
  const [messages] = await builder.prepareMessages(agent, "which food?", createRunContext(), state);
  return systemContents(messages).join("\n");
}

describe("TestToolContextOnlyForAgentsWithTools", () => {
  it("test_a_tool_less_agent_is_not_given_it", async () => {
    const text = await systemText(builderAgent(), cartContext());
    expect(text).not.toContain(CART);
    expect(text).not.toContain("Current tool context");
  });

  it("test_a_handoff_only_agent_is_not_given_it", async () => {
    const agent = builderAgent();
    agent.handoffs = [new Handoff({ targetAgent: "executor", description: "does the shop work" })];
    expect(agent.getToolsForLlm().length).toBeGreaterThan(0);
    expect(await systemText(agent, cartContext())).not.toContain(CART);
  });

  it("test_an_agent_with_a_tool_still_gets_it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z0-9:-]{4,20}$/), async (cart) => {
        const agent = builderAgent();
        agent.tools = [SHOP_TOOL];
        const text = await systemText(agent, cartContext(cart));
        expect(text).toContain(cart);
        expect(text).toContain("Current tool context");
      }),
      runs,
    );
  });
});
