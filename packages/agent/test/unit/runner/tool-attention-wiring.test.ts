// Ported from tests/unit/agent/test_tool_attention_wiring.py @ continuum 2.1.0 (fa2f7de)
// Tool attention is wired into the non-streaming executor: the filtered tools the message builder
// left in context.metadata reach the LLM, all tools otherwise; the promoted set is replaced each
// turn; AgentConfig.toDict() carries tool_attention. runStream reads the same filtered tools.
import { ToolAttentionConfig, ToolAttentionRouter } from "@shyftlabs/continuum-tools/attention";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  BaseAgent,
  createRunContext,
  Executor,
  RunState,
} from "../../../src/index.js";
import { llmResponse, runs } from "./runner-fakes.js";
import { scriptedStream, streamRunner } from "./stream-fakes.js";

type Dict = Record<string, unknown>;

const dictTool = (name: string): Dict => ({
  type: "function",
  function: { name, description: `Does ${name}`, parameters: {} },
});

const toolNames = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9_]{0,10}$/), {
  minLength: 3,
  maxLength: 8,
});

function agentWith(tools: Dict[], toolAttention: ToolAttentionConfig | null): BaseAgent {
  const agent = new BaseAgent({
    name: "test_agent",
    model: "gpt-4",
    config: new AgentConfig({ toolAttention }),
  });
  vi.spyOn(agent, "getToolsForLlm").mockReturnValue(tools as never);
  return agent;
}

/** The `tools` the executor sent to the LLM on its first call. */
async function toolsSent(agent: BaseAgent, metadata: Dict = {}): Promise<unknown> {
  const llm = { chat: vi.fn(async () => llmResponse("Done")) };
  const messages = [{ role: "user", content: "find dog food" }];
  const rs = new RunState({ runId: "run-1" });
  rs.pushAgent(agent.name);
  rs.messages = [...messages];
  const ctx = createRunContext({ runId: "run-1", traceId: "trace-1", maxTurns: 5, metadata });
  await new Executor({ llmClient: llm }).executeLoop(agent, messages, ctx, rs);
  return (llm.chat.mock.calls[0] as unknown as [unknown, { tools: unknown }])[1].tools;
}

describe("TestExecutorToolAttentionWiring", () => {
  it("test_executor_uses_filtered_tools_from_apply_tool_attention", async () => {
    await fc.assert(
      fc.asyncProperty(toolNames, async (names) => {
        const filtered = [dictTool(names[0] as string)];
        const agent = agentWith(
          names.map(dictTool),
          new ToolAttentionConfig({ k: 2, minTools: 3 }),
        );
        const sent = (await toolsSent(agent, { _filtered_tools: filtered })) as Dict[];
        expect(sent).toEqual(filtered);
        expect(sent).toHaveLength(1);
      }),
      runs,
    );
  });

  it("test_executor_falls_back_to_all_tools_when_apply_returns_none", async () => {
    await fc.assert(
      fc.asyncProperty(toolNames, async (names) => {
        // The router decided not to filter: no _filtered_tools in the metadata.
        const all = names.map(dictTool);
        const agent = agentWith(all, new ToolAttentionConfig({ k: 2, minTools: 3 }));
        expect(await toolsSent(agent)).toEqual(all);
      }),
      runs,
    );
  });

  it("test_executor_skips_tool_attention_when_not_configured", async () => {
    await fc.assert(
      fc.asyncProperty(toolNames, async (names) => {
        const all = names.map(dictTool);
        expect(await toolsSent(agentWith(all, null))).toEqual(all);
      }),
      runs,
    );
  });
});

/** The `tools` runStream sent to `chatStream` on its first call. */
async function toolsStreamed(agent: BaseAgent, metadata: Dict = {}): Promise<unknown> {
  const chatStream = scriptedStream([{ content: "Done" }]);
  const { runner } = streamRunner({
    chatStream,
    context: createRunContext({ runId: "run-1", traceId: "trace-1", maxTurns: 5, metadata }),
    messages: [{ role: "user", content: "find dog food" }],
  });
  for await (const _ of runner.runStream(agent, "find dog food"));
  return (chatStream.mock.calls[0] as [unknown, { tools: unknown }])[1].tools;
}

describe("TestRunStreamToolAttentionWiring", () => {
  it("test_run_stream_uses_filtered_tools_from_apply_tool_attention", async () => {
    await fc.assert(
      fc.asyncProperty(toolNames, async (names) => {
        const filtered = [dictTool(names[0] as string)];
        const agent = agentWith(
          names.map(dictTool),
          new ToolAttentionConfig({ k: 2, minTools: 3 }),
        );
        const sent = (await toolsStreamed(agent, { _filtered_tools: filtered })) as Dict[];
        expect(sent).toEqual(filtered);
        expect(sent).toHaveLength(1);
      }),
      runs,
    );
  });

  it("test_run_stream_falls_back_to_all_tools_when_apply_returns_none", async () => {
    await fc.assert(
      fc.asyncProperty(toolNames, async (names) => {
        // The router decided not to filter: no _filtered_tools in the metadata.
        const all = names.map(dictTool);
        const agent = agentWith(all, new ToolAttentionConfig({ k: 2, minTools: 3 }));
        expect(await toolsStreamed(agent)).toEqual(all);
      }),
      runs,
    );
  });
});

describe("TestMultiTurnPromotedSet", () => {
  function router(searchReturns: string[], minTools = 3) {
    const r = new ToolAttentionRouter(new ToolAttentionConfig({ k: 5, minTools }));
    const search = vi.fn(async () => searchReturns);
    r._initialized = true;
    r._registry = { ready: true, search } as never;
    return { r, search };
  }
  const messages = [{ role: "user", content: "find dog food" }];

  it("test_promoted_set_is_overwritten_not_accumulated", async () => {
    await fc.assert(
      fc.asyncProperty(toolNames, async (names) => {
        const [first, second] = names as [string, string];
        const { r, search } = router([first]);
        const ctx: { metadata: Dict } = { metadata: {} };
        await r.route(messages, names.map(dictTool), ctx);
        let promoted = ctx.metadata.promoted_tools as Set<string>;
        expect(promoted.has(first)).toBe(true);
        expect(promoted.has(second)).toBe(false);
        // Turn 2 routes elsewhere: the promoted set is replaced, nothing carries over.
        search.mockResolvedValue([second]);
        await r.route(messages, names.map(dictTool), ctx);
        promoted = ctx.metadata.promoted_tools as Set<string>;
        expect(promoted.has(second)).toBe(true);
        expect(promoted.has(first)).toBe(false);
      }),
      runs,
    );
  });

  it("test_each_turn_writes_independent_promoted_set", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 5, maxLength: 8 }),
        async (names) => {
          const [a, b, c, d] = names as [string, string, string, string];
          const { r, search } = router([a, b]);
          const ctx: { metadata: Dict } = { metadata: {} };
          await r.route(messages, names.map(dictTool), ctx);
          const turn1 = new Set(ctx.metadata.promoted_tools as Set<string>); // snapshot
          search.mockResolvedValue([c, d]);
          await r.route(messages, names.map(dictTool), ctx);
          const turn2 = ctx.metadata.promoted_tools as Set<string>;
          expect(turn2.has(c) && turn2.has(d)).toBe(true);
          expect(turn1.has(a)).toBe(true);
          expect(turn1.has(c)).toBe(false);
        },
      ),
      runs,
    );
  });
});

describe("TestAgentConfigToDict", () => {
  it("test_to_dict_includes_tool_attention_when_configured", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 50 }),
        (k, minTools) => {
          const d = new AgentConfig({
            toolAttention: new ToolAttentionConfig({ k, minTools, threshold: 0.1 }),
          }).toDict().tool_attention as Dict;
          expect(d).not.toBeNull();
          expect(d.k).toBe(k);
          expect(d.min_tools).toBe(minTools);
          expect(d.threshold).toBe(0.1);
        },
      ),
      runs,
    );
  });

  it("test_to_dict_has_none_tool_attention_when_not_configured", () => {
    expect(new AgentConfig().toDict().tool_attention).toBeNull();
  });

  it("test_to_dict_includes_all_tool_attention_fields", () => {
    const ta = new ToolAttentionConfig({
      k: 7,
      minTools: 12,
      threshold: 0.2,
      alwaysPromote: ["think"],
      collectionName: "my_collection",
      embeddingModel: "all-MiniLM-L6-v2",
      embeddingDim: 384,
    });
    const d = new AgentConfig({ toolAttention: ta }).toDict().tool_attention as Dict;
    expect(d).toEqual(
      expect.objectContaining({
        k: 7,
        min_tools: 12,
        threshold: 0.2,
        always_promote: ["think"],
        collection_name: "my_collection",
        embedding_model: "all-MiniLM-L6-v2",
        embedding_dim: 384,
      }),
    );
  });
});
