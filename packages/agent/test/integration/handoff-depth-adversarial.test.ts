// Ported from tests/integration/test_handoff_depth_adversarial.py @ continuum 2.1.0 (fa2f7de)
// Handoff depth limiting and cycle detection through a real HandoffManager and a stubbed inner
// executor (no LLM, no Redis): the hop that reaches maxDepth is refused, cycles are caught,
// missing targets fail cleanly, and the diamond topology shows why branches need their own state.
// Depths and agent names are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { BaseAgent, Handoff, HandoffExecutor, HandoffManager, RunState } from "../../src/index.js";
import { generateRunId } from "../../src/types/enums.js";
import type { RunContext } from "../../src/types/run-context.js";

const runs = { numRuns: 15 } as const;

function makeAgent(name: string, handoffs: string[] = []): BaseAgent {
  return new BaseAgent({
    name,
    instructions: `I am ${name}.`,
    handoffs: handoffs.map((t) => new Handoff({ targetAgent: t, description: "" })),
  });
}

function makeRunState(stack: string[] = []): RunState {
  const state = new RunState({ runId: generateRunId() });
  for (const name of stack) state.pushAgent(name);
  return state;
}

const toolCall = (reason = "test reason") => ({
  function: { name: "handoff_to_target", arguments: JSON.stringify({ reason }) },
  id: "tc-001",
});

function makeExecutor(maxDepth = 10): HandoffExecutor {
  const inner = {
    executeLoop: vi.fn(async () => ({
      content: "done",
      structuredOutput: null,
      messages: [],
      turnCount: 1,
      usage: { totalTokens: 0 },
      agentsUsed: [],
      status: "success",
    })),
  };
  return new HandoffExecutor({
    handoffManager: new HandoffManager({ llmClient: null, maxDepth }),
    agentRegistry: {},
    executor: inner as never,
  });
}

/** A plain-object context, as Python's SimpleNamespace. */
const makeContext = () =>
  ({
    runId: generateRunId(),
    sessionId: null,
    traceId: null,
    userId: null,
    conversationId: null,
    metadata: {},
    agentStack: [],
    recorder: null,
    maxTurns: 25,
    dataLabels: new Set<string>(),
    disableMemoryWrites: false,
  }) as unknown as RunContext;

async function hop(ex: HandoffExecutor, from: BaseAgent, target: string, state: RunState) {
  return ex.executeHandoff(from, target, toolCall(), [], makeContext(), state);
}

/** Register a source declaring `target` and the target itself. */
function pair(ex: HandoffExecutor, src: string, dst: string): BaseAgent {
  const source = makeAgent(src, [dst]);
  ex.registerAgent(source);
  ex.registerAgent(makeAgent(dst));
  return source;
}

const stackOf = (n: number) => Array.from({ length: n }, (_, i) => `agent-${i}`);

describe("TestHandoffDepthLimit", () => {
  it("test_chain_below_limit_succeeds", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 12 }), async (maxDepth) => {
        const ex = makeExecutor(maxDepth);
        const src = pair(ex, "src", "dst");
        const result = await hop(ex, src, "dst", makeRunState(stackOf(maxDepth - 1)));
        expect(result.success).toBe(true);
      }),
      runs,
    );
  });

  it("test_hop_at_exact_limit_is_blocked", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 12 }), async (maxDepth) => {
        const ex = makeExecutor(maxDepth);
        const src = pair(ex, "src", "dst");
        const result = await hop(ex, src, "dst", makeRunState(stackOf(maxDepth)));
        expect(result.success).toBe(false);
        expect(result.error?.toLowerCase()).toContain("depth");
      }),
      runs,
    );
  });

  it("test_custom_max_depth_respected", async () => {
    const ex = makeExecutor(2);
    const src = pair(ex, "src", "dst");
    const result = await hop(ex, src, "dst", makeRunState(["agent-0", "agent-1"]));
    expect(result.success).toBe(false);
    expect(result.error?.toLowerCase()).toContain("depth");
  });

  it("test_max_depth_zero_blocks_first_hop", async () => {
    const ex = makeExecutor(0);
    const src = pair(ex, "src", "dst");
    const result = await hop(ex, src, "dst", makeRunState());
    expect(result.success).toBe(false);
    expect(result.error?.toLowerCase()).toContain("depth");
  });

  it("test_successful_hop_pushes_onto_stack", async () => {
    const ex = makeExecutor(10);
    const src = pair(ex, "src", "dst");
    const state = makeRunState();
    const result = await hop(ex, src, "dst", state);
    expect(result.success).toBe(true);
    expect(state.agentStack).toContain("dst");
  });
});

describe("TestHandoffCycleDetection", () => {
  it("test_direct_cycle_is_blocked", async () => {
    const ex = makeExecutor(10);
    ex.registerAgent(makeAgent("agent-a"));
    const b = makeAgent("agent-b", ["agent-a"]);
    ex.registerAgent(b);
    const result = await hop(ex, b, "agent-a", makeRunState(["agent-a"]));
    expect(result.success).toBe(false);
    expect(result.error?.toLowerCase()).toContain("cycle");
  });

  it("test_indirect_cycle_is_blocked", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (n) => {
        const ex = makeExecutor(10);
        ex.registerAgent(makeAgent("agent-0"));
        const c = makeAgent("agent-c", ["agent-0"]);
        ex.registerAgent(c);
        const result = await hop(ex, c, "agent-0", makeRunState(stackOf(n)));
        expect(result.success).toBe(false);
        expect(result.error?.toLowerCase()).toContain("cycle");
      }),
      runs,
    );
  });

  it("test_non_cycle_different_target_succeeds", async () => {
    const ex = makeExecutor(10);
    const b = pair(ex, "agent-b", "agent-c");
    const result = await hop(ex, b, "agent-c", makeRunState(["agent-a"]));
    expect(result.success).toBe(true);
  });
});

describe("TestHandoffMissingTarget", () => {
  it("test_unregistered_and_undefined_target_fails_cleanly", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^ghost-[a-z0-9]{1,8}$/), async (ghost) => {
        const ex = makeExecutor();
        const src = makeAgent("src");
        ex.registerAgent(src);
        const result = await hop(ex, src, ghost, makeRunState());
        expect(result.success).toBe(false);
        expect(result.error).toContain(ghost);
      }),
      runs,
    );
  });

  it("test_defined_but_not_registered_target_fails_cleanly", async () => {
    const ex = makeExecutor();
    const src = makeAgent("src", ["billing"]);
    ex.registerAgent(src);
    const result = await hop(ex, src, "billing", makeRunState());
    expect(result.success).toBe(false);
    expect(result.error).toContain("billing");
  });
});

describe("TestDiamondTopology", () => {
  it("test_isolated_states_both_branches_reach_D", async () => {
    const ex = makeExecutor(10);
    const b = makeAgent("agent-b", ["agent-d"]);
    const c = makeAgent("agent-c", ["agent-d"]);
    for (const a of [b, c, makeAgent("agent-d")]) ex.registerAgent(a);
    const [rb, rc] = await Promise.all([
      hop(ex, b, "agent-d", makeRunState(["agent-a", "agent-b"])),
      hop(ex, c, "agent-d", makeRunState(["agent-a", "agent-c"])),
    ]);
    expect(rb.success, rb.error ?? "").toBe(true);
    expect(rc.success, rc.error ?? "").toBe(true);
  });

  it("test_shared_state_second_branch_sees_false_cycle", async () => {
    const ex = makeExecutor(10);
    const b = makeAgent("agent-b", ["agent-d"]);
    const c = makeAgent("agent-c", ["agent-d"]);
    for (const a of [b, c, makeAgent("agent-d")]) ex.registerAgent(a);
    const shared = makeRunState(["agent-a"]);
    const rb = await hop(ex, b, "agent-d", shared);
    const rc = await hop(ex, c, "agent-d", shared);
    expect(rb.success, rb.error ?? "").toBe(true);
    expect(rc.success).toBe(false);
    expect(rc.error?.toLowerCase()).toContain("cycle");
  });
});
