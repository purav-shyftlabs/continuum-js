// Ported from tests/integration/test_handoff_stack_cleanup_adversarial.py @ continuum 2.1.0 (fa2f7de)
// agent_stack cleanup on handoff FAILURE through the real Executor, HandoffExecutor and
// HandoffManager with a scripted LLM (no network): a failed hop never leaves the target on the
// stack (return_to_parent True or False), so a retry of the same target is not mistaken for a
// cycle. Agent names, answers and error texts are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  BaseAgent,
  Executor,
  Handoff,
  HandoffExecutor,
  HandoffManager,
  RunContext,
  RunState,
} from "../../src/index.js";
import { generateRunId } from "../../src/types/enums.js";

const runs = { numRuns: 15 } as const;
const names = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), {
  minLength: 2,
  maxLength: 2,
});
const text = fc
  .stringMatching(/^[A-Za-z][A-Za-z0-9 .,]{0,30}$/)
  .filter((t) => !t.toLowerCase().includes("cycle"));

const handoffCall = (target: string, id = "tc-1") => ({
  id,
  type: "function",
  function: { name: `handoff_to_${target}`, arguments: '{"reason": "test"}' },
  toDict() {
    return { id: this.id, type: this.type, function: { ...this.function } };
  },
});

const reply = (content: string | null, toolCalls: unknown[] | null = null) => ({
  content,
  tool_calls: toolCalls,
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  model: "test-model",
});

/** A real Executor + HandoffExecutor over a scripted `chat` (call number → reply or throw). */
function build(chat: (i: number) => unknown, src: BaseAgent, dst: BaseAgent) {
  let i = 0;
  const llm = { chat: vi.fn(async () => chat(++i)) };
  const he = new HandoffExecutor({
    handoffManager: new HandoffManager({ llmClient: null, maxDepth: 10 }),
    agentRegistry: {},
  });
  // The Executor constructor back-wires he's executor to itself.
  const executor = new Executor({
    llmClient: llm as never,
    toolHandler: null,
    handoffExecutor: he,
  });
  he.registerAgent(src);
  he.registerAgent(dst);
  return executor;
}

function rootState(root: string): RunState {
  const state = new RunState({ runId: generateRunId() });
  state.pushAgent(root);
  state.currentAgent = root;
  state.entryAgent = root;
  return state;
}

const agents = (s: string, d: string, returnToParent: boolean) => [
  new BaseAgent({
    name: s,
    instructions: `I am ${s}.`,
    handoffs: [new Handoff({ targetAgent: d, description: "", returnToParent })],
  }),
  new BaseAgent({ name: d, instructions: `I am ${d}.` }),
];

async function runOnce(
  returnToParent: boolean,
  s: string,
  d: string,
  boom: string,
  answer: string,
) {
  const [src, dst] = agents(s, d, returnToParent) as [BaseAgent, BaseAgent];
  const executor = build(
    (i) => {
      if (i === 1) return reply(null, [handoffCall(d)]); // src turn 1: request the handoff
      if (i === 2) throw new Error(boom); // dst turn 1: fail AFTER the push
      return reply(answer); // src turn 2: recover with a plain answer
    },
    src,
    dst,
  );
  const state = rootState(s);
  const response = await executor.executeLoop(
    src,
    [{ role: "user", content: "hi" }],
    new RunContext({ runId: generateRunId(), maxTurns: 10 }),
    state,
  );
  return { response, state };
}

describe("TestHandoffFailureStackCleanup", () => {
  it("test_failed_handoff_no_return_to_parent_leaks_stack", async () => {
    await fc.assert(
      fc.asyncProperty(names, text, text, async ([s, d], boom, answer) => {
        const { response, state } = await runOnce(false, s as string, d as string, boom, answer);
        expect(response.content).toBe(answer);
        expect(state.agentStack).not.toContain(d);
        expect(state.agentStack).toEqual([s]);
      }),
      runs,
    );
  });

  it("test_failed_handoff_with_return_to_parent_cleans_stack", async () => {
    await fc.assert(
      fc.asyncProperty(names, text, text, async ([s, d], boom, answer) => {
        const { state } = await runOnce(true, s as string, d as string, boom, answer);
        expect(state.agentStack).toEqual([s]);
      }),
      runs,
    );
  });

  it("test_repeated_failed_handoff_same_target_allows_retry", async () => {
    await fc.assert(
      fc.asyncProperty(names, text, text, async ([s, d], boom, answer) => {
        const [src, dst] = agents(s as string, d as string, false) as [BaseAgent, BaseAgent];
        const executor = build(
          (i) => {
            if (i === 1) return reply(null, [handoffCall(d as string, "tc-1")]);
            if (i === 2) throw new Error(boom); // the first attempt fails
            if (i === 3) return reply(null, [handoffCall(d as string, "tc-2")]); // retry
            return reply(answer);
          },
          src,
          dst,
        );
        const state = rootState(s as string);
        const response = await executor.executeLoop(
          src,
          [{ role: "user", content: "hi" }],
          new RunContext({ runId: generateRunId(), maxTurns: 10 }),
          state,
        );
        const toolMsgs = state.messages
          .filter((m) => m.role === "tool")
          .map((m) => String(m.content ?? ""));
        expect(toolMsgs.join(" ").toLowerCase()).not.toContain("cycle");
        // The retry ran dst; a successful return_to_parent=False hop returns dst's answer.
        expect(response.content).toBe(answer);
      }),
      runs,
    );
  });
});
