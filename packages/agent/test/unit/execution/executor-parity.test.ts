// TS-only: Executor behaviour from spec 01 §3.5 / §4.17 with no dedicated Python test: the handoff
// `continue` semantics, known Python quirks kept for parity (PARITY(py-2.1.0)), the NEED_TOOL
// fallback, think/retrieve interception, the reasoning pass, gateway metadata, the ambient policy
// and the ReAct parser. Inputs are generated.
import { getActivePolicy, PolicyStore } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  Executor,
  type HandoffResult,
  MaxTurnsExceededError,
  RunContext,
  type ToolExecutionSummary,
} from "../../../src/index.js";
import {
  agent,
  ctx,
  FakeToolCall,
  handoffTc,
  llmFrom,
  resp,
  router,
  runLoop,
  runs,
  scriptedLlm,
  stateWith,
  stubHandoff,
  words,
} from "./executor-fakes.js";

type Dict = Record<string, unknown>;
const tool = (name: string) => ({
  type: "function",
  function: { name, description: "d", parameters: { type: "object", properties: {} } },
});
const ident = fc.stringMatching(/^[a-z][a-z_]{1,10}$/);

describe("handoff continue semantics", () => {
  it("a return_to_parent success continues to the NEXT handoff call of the same turn", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(ident, { minLength: 2, maxLength: 4 }), async (targets) => {
        const calls = targets.map((t, i) => handoffTc(t, { reason: t }, `tc-${i}`));
        const llm = scriptedLlm(resp("", { toolCalls: calls }), resp("final"));
        const stub = stubHandoff();
        const rs = stateWith("triage");
        const out = await runLoop(llm, router(targets), { state: rs, handoff: stub });
        // Every handoff ran within turn 1, then the parent's LLM ran once more.
        expect(stub.executeHandoff).toHaveBeenCalledTimes(targets.length);
        expect(llm.chat).toHaveBeenCalledTimes(2);
        expect(out.turnCount).toBe(2);
        const toolMsgs = out.messages.filter((m) => m.role === "tool");
        expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(calls.map((c) => c.id));
        expect(rs.agentStack).toEqual(["triage"]); // each child popped
      }),
      runs,
    );
  });

  it("a failed handoff appends 'Handoff failed: <error>' and the run goes on", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (error) => {
        const stub = {
          executeHandoff: vi.fn(
            async () => ({ success: false, response: null, error }) as unknown as HandoffResult,
          ),
        };
        const llm = scriptedLlm(resp("", { toolCalls: [handoffTc("billing")] }), resp("ok"));
        const out = await runLoop(llm, router(["billing"]), {
          state: stateWith("triage"),
          handoff: stub,
        });
        expect(out.messages.find((m) => m.role === "tool")?.content).toBe(
          `Handoff failed: ${error}`,
        );
      }),
      runs,
    );
  });
});

describe("PARITY(py-2.1.0) quirks", () => {
  it("loop guard: an empty reason never matches the chain entry, so the guard stays off", async () => {
    // The executor defaults reason "" to "Handoff requested"; the chain stores "".
    const llm = scriptedLlm(resp("", { toolCalls: [handoffTc("billing", { reason: "" })] }));
    const err = await runLoop(llm, router(["billing"]), {
      context: ctx(6),
      state: stateWith("triage"),
      handoff: stubHandoff(),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MaxTurnsExceededError);
  });

  it("summary cap: a full list holding one entry raises IndexError on merge", async () => {
    const context = ctx(1);
    const handler = {
      executeToolsBatch: vi.fn(
        async (_a: unknown, tcs: FakeToolCall[], c: RunContext, s: ToolExecutionSummary) => {
          s.addToolExecution("lookup", 1.0);
          c.maxTurns = 2; // the cap (max_turns at loop start) stays 1
          return tcs.map((tc) => ({ role: "tool", tool_call_id: tc.id, content: "r" }));
        },
      ),
    };
    const tc = new FakeToolCall("c1", "lookup", "{}");
    const err = await runLoop(scriptedLlm(resp("", { toolCalls: [tc] })), agent(), {
      context,
      toolHandler: handler,
    }).catch((e: unknown) => e);
    expect((err as Error).name).toBe("IndexError");
  });

  it("NEED_TOOL with nothing after the marker raises IndexError", async () => {
    const err = await runLoop(scriptedLlm(resp("NEED_TOOL:   ")), agent()).catch((e: unknown) => e);
    expect((err as Error).name).toBe("IndexError");
  });
});

describe("turn handling", () => {
  it("NEED_TOOL promotes the named tool and retries once with it", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(ident, { minLength: 2, maxLength: 4 }),
        fc.constantFrom("", ".", ",", ";"),
        async (names, punct) => {
          const [first, needed] = names as [string, string];
          const a = agent({ tools: names.map(tool) });
          const context = ctx();
          context.metadata._filtered_tools = [tool(first)];
          const llm = scriptedLlm(resp(`NEED_TOOL: ${needed}${punct} please`), resp("done"));
          await runLoop(llm, a, { context });
          const retryTools = (llm.chat.mock.calls[1]?.[1] as Dict | undefined)?.tools as Dict[];
          expect(retryTools.map((t) => (t.function as Dict).name)).toEqual([first, needed]);
          expect([...(context.metadata.promoted_tools as Set<string>)]).toContain(needed);
        },
      ),
      runs,
    );
  });

  it("think calls are answered inline and recorded as 'Thought recorded.'", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (thought) => {
        const tc = new FakeToolCall("t1", "think", JSON.stringify({ thought }));
        const out = await runLoop(scriptedLlm(resp("", { toolCalls: [tc] }), resp("ok")), agent());
        expect(out.messages[2]).toEqual({
          role: "tool",
          tool_call_id: "t1",
          content: "Thought recorded.",
        });
      }),
      runs,
    );
  });

  it("a retrieve-only turn does not consume the max_turns budget", async () => {
    const tc = new FakeToolCall("r1", "continuum_headroom_retrieve", '{"hash": "abc"}');
    const llm = scriptedLlm(resp("", { toolCalls: [tc] }), resp("answer"));
    const out = await runLoop(llm, agent(), { context: ctx(1) });
    expect(out.content).toBe("answer");
    expect(out.turnCount).toBe(1);
    expect(out.messages[2]?.role).toBe("tool");
  });

  it("regular tool calls without a tool handler leave the tool_calls dangling", async () => {
    const tc = new FakeToolCall("c1", "lookup", "{}");
    const out = await runLoop(scriptedLlm(resp("", { toolCalls: [tc] }), resp("ok")), agent());
    expect(out.messages.filter((m) => m.role === "tool")).toHaveLength(0);
  });

  it("the reasoning pass sends the think-first prompt with max_tokens 512 and no tools", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (reasoning) => {
        const llm = scriptedLlm(resp(reasoning), resp("final"));
        const out = await runLoop(llm, agent({}, { reasoningMode: true }));
        const [msgs, opts] = llm.chat.mock.calls[0] as [Dict[], Dict];
        expect(msgs.at(-1)?.content).toContain("think step-by-step");
        expect((opts.config as { maxTokens: number }).maxTokens).toBe(512);
        expect(opts.tools).toBeUndefined();
        expect(out.messages).toContainEqual({
          role: "system",
          content: `<reasoning>\n${reasoning}\n</reasoning>`,
        });
      }),
      runs,
    );
  });

  it("the Smart Gateway gets session_id (or run_id) and trace_id in extra_body.metadata", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(ident, { nil: null }), ident, async (sessionId, runId) => {
        overrideSettings({ smartGatewayUrl: "http://gateway.test" });
        const llm = scriptedLlm(resp("ok"));
        const context = new RunContext({ runId, sessionId, traceId: "tr" });
        await runLoop(llm, agent(), { context });
        const opts = llm.chat.mock.calls[0]?.[1] as Dict;
        expect((opts.config as { extraBody: Dict }).extraBody).toEqual({
          metadata: { session_id: sessionId || runId, trace_id: "tr" },
        });
        expect(opts.traceMetadata).toEqual(sessionId ? { session_id: sessionId } : null);
      }),
      runs,
    );
  });

  it("every chat call sees the agent's policy published as the ambient policy", async () => {
    const store = new PolicyStore();
    const seen: unknown[] = [];
    const llm = llmFrom(() => {
      const p = getActivePolicy();
      seen.push(p ? [p.policyStore, p.subject] : null);
      return resp("ok");
    });
    await runLoop(llm, agent({ name: "gated", policyStore: store }), { state: stateWith("gated") });
    expect(seen).toEqual([[store, "gated"]]);
    expect(getActivePolicy()).toBeNull();
  });
});

describe("_parseReactAction", () => {
  const ex = new Executor();

  it("the last Action line wins and its Action Input JSON becomes the args", () => {
    fc.assert(
      fc.property(
        fc.array(ident, { minLength: 1, maxLength: 3 }),
        fc.dictionary(ident, fc.integer()),
        (actions, args) => {
          const text = `${actions.map((a) => `Thought: x\nAction: ${a}`).join("\n")}\nAction Input: ${JSON.stringify(args)}`;
          const [action, input, final] = ex._parseReactAction(text);
          expect(action).toBe(actions.at(-1));
          expect(input).toEqual(args);
          expect(final).toBeNull();
        },
      ),
      runs,
    );
  });

  it("Final Answer returns the stripped text after the marker", () => {
    fc.assert(
      fc.property(words, (answer) => {
        const [action, input, final] = ex._parseReactAction(
          `Action: Final Answer\nFinal Answer:  ${answer} \n`,
        );
        expect([action, input, final]).toEqual(["Final Answer", null, answer.trim()]);
      }),
      runs,
    );
  });

  it("invalid Action Input JSON gives {}, a missing one null, no Action all nulls", () => {
    fc.assert(
      fc.property(ident, words, (a, w) => {
        expect(ex._parseReactAction(`Action: ${a}\nAction Input: {nope}`)[1]).toEqual({});
        expect(ex._parseReactAction(`Action: ${a}`)[1]).toBeNull();
        expect(ex._parseReactAction(w)).toEqual([null, null, null]);
      }),
      runs,
    );
  });

  it("_truncateBeforeObservation cuts at the first fabricated Observation", () => {
    fc.assert(
      fc.property(words, words, (head, tail) => {
        expect(ex._truncateBeforeObservation(`${head}  \nObservation: ${tail}`)).toBe(
          head.trimEnd(),
        );
        expect(ex._truncateBeforeObservation(head)).toBe(head);
      }),
      runs,
    );
  });

  it("_executeReactTool names a missing tool handler and wraps a failure", async () => {
    await fc.assert(
      fc.asyncProperty(ident, words, async (name, msg) => {
        const context = new RunContext({ runId: "run_abcdefgh" });
        expect(await ex._executeReactTool(agent(), name, {}, context)).toBe(
          `Tool '${name}' is not available`,
        );
        const failing = new Executor({
          toolHandler: { executeToolsBatch: async () => Promise.reject(new Error(msg)) },
        });
        expect(await failing._executeReactTool(agent(), name, {}, context)).toBe(
          `Error executing '${name}': ${msg}`,
        );
      }),
      runs,
    );
  });
});
