// Ported from tests/unit/test_handoff_lifecycle_integration.py @ continuum 2.1.0 (fa2f7de)
// Lifecycle-hook ordering across a real handoff, through runner.run() with the real executor and
// handoff-executor wiring (only the LLM and peripheral services are faked): A.on_start ->
// B.on_start -> B.on_end -> A.on_end, and with return_to_parent A gives the final answer.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  BaseAgent,
  CircuitBreaker,
  Executor,
  Handoff,
  HandoffExecutor,
  type HandoffManager,
  RunnerConfig,
  RunState,
  ToolHandler,
  ToolService,
} from "../../../src/index.js";
import { runs } from "./runner-fakes.js";

const answer = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 .,]{0,30}$/);

type Dict = Record<string, unknown>;

const usage = () => ({ prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 });

class FakeToolCall {
  function: { name: string; arguments: string };
  constructor(
    readonly id: string,
    name: string,
    args: string,
  ) {
    this.function = { name, arguments: args };
  }
  toDict(): Dict {
    return { id: this.id, function: { ...this.function } };
  }
}

const handoffResponse = (target: string) => ({
  content: "",
  tool_calls: [new FakeToolCall("tc-1", `handoff_to_${target}`, '{"reason": "specialist"}')],
  usage: usage(),
  model: "model-a",
});
const finalResponse = (text: string, model: string) => ({
  content: text,
  tool_calls: null,
  usage: usage(),
  model,
});

/** A runner assembled field by field (Python `AgentRunner.__new__`): real execution, fake periphery. */
function buildRunner(a: BaseAgent, b: BaseAgent, llm: { chat: unknown }): AgentRunner {
  const runner = Object.create(AgentRunner.prototype) as AgentRunner;
  Object.assign(runner, {
    _llmClient: llm,
    _memoryClient: null,
    _sessionClient: null,
    _toolExecutor: null,
    _tracingManager: null,
    _stateManager: null,
    _config: new RunnerConfig(),
    _agentRegistry: { [a.name]: a, [b.name]: b },
    _circuitBreaker: new CircuitBreaker({ threshold: 5, cooldown: 60 }),
    _artifactLock: Promise.resolve(),
  });
  // Deterministic handoff manager (summarization and tracing are not under test).
  const hm = {
    maxDepth: 10,
    detectCycle: vi.fn(() => false),
    prepareHandoff: vi.fn(async () => ({ handoffId: "h1", toDict: () => ({ to_agent: b.name }) })),
    buildHandoffMessages: vi.fn(() => [{ role: "user", content: "handle this" }]),
    traceHandoff: vi.fn(async () => undefined),
  };
  runner._handoffManager = hm as unknown as HandoffManager;
  runner._toolService = new ToolService({ toolExecutor: null, config: runner._config });
  runner._toolHandler = new ToolHandler(runner._toolService);
  runner._handoffExecutor = new HandoffExecutor({
    handoffManager: runner._handoffManager,
    agentRegistry: runner._agentRegistry,
  });
  runner._executor = new Executor({
    llmClient: llm as never,
    toolHandler: runner._toolHandler,
    handoffExecutor: runner._handoffExecutor,
  });
  runner._handoffExecutor.setExecutor(runner._executor);
  for (const x of Object.values(runner._agentRegistry)) runner._handoffExecutor.registerAgent(x);

  runner._contextService = {
    createRunState: vi.fn(async (agent: BaseAgent, context: { runId: string }) => {
      const rs = new RunState({ runId: context.runId });
      rs.pushAgent(agent.name);
      return rs;
    }),
    saveRunState: vi.fn(async () => undefined),
  } as never;
  runner._lifecycle = {
    startTrace: vi.fn(async () => false),
    reportMetrics: vi.fn(async () => undefined),
    reportError: vi.fn(async () => undefined),
    endTrace: vi.fn(async () => undefined),
  } as never;
  runner._messageBuilder = {
    prepareMessages: vi.fn(async () => [[{ role: "user", content: "hi" }], 0]),
  } as never;
  runner._sessionService = {} as never;
  runner._finalizer = {
    finalize: vi.fn(async () => undefined),
    handleError: vi.fn(async () => undefined),
  } as never;
  return runner;
}

describe("test_handoff_lifecycle_integration", () => {
  it("test_handoff_hook_ordering_end_to_end", async () => {
    await fc.assert(
      fc.asyncProperty(answer, answer, async (aAnswer, bAnswer) => {
        const events: string[] = [];
        const hook = (label: string) => () => {
          events.push(label);
        };
        const agentB = new BaseAgent({
          name: "agent-b",
          instructions: "specialist",
          model: "model-b",
          config: new AgentConfig(),
          memoryConfig: new AgentMemoryConfig(),
          onStart: hook("b_start"),
          onEnd: hook("b_end"),
        });
        const agentA = new BaseAgent({
          name: "agent-a",
          instructions: "triage",
          model: "model-a",
          config: new AgentConfig(),
          memoryConfig: new AgentMemoryConfig(),
          handoffs: [new Handoff({ targetAgent: "agent-b", description: "for specialist work" })],
          onStart: hook("a_start"),
          onEnd: hook("a_end"),
        });
        // model-a hands off, then (after return-to-parent) finalizes; model-b finalizes at once.
        const responses: Record<string, unknown[]> = {
          "model-a": [handoffResponse("agent-b"), finalResponse(aAnswer, "model-a")],
          "model-b": [finalResponse(bAnswer, "model-b")],
        };
        const llm = {
          chat: vi.fn(async (_m: unknown, o: { config: { model: string } }) =>
            responses[o.config.model]?.shift(),
          ),
        };
        const result = await buildRunner(agentA, agentB, llm).run(agentA, "please help");
        // return_to_parent (the default) means A produces the final user-facing answer.
        expect(result.content).toBe(aAnswer);
        expect(events).toEqual(["a_start", "b_start", "b_end", "a_end"]);
      }),
      runs,
    );
  });
});
