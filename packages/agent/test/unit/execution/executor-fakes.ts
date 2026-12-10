// TS-only: shared fakes for the ported Executor tests: tool calls with toDict(), scripted LLM
// responses, stub handoff executors (Python's _StubHandoff variants) and generators.
import fc from "fast-check";
import { type Mock, vi } from "vitest";
import {
  AgentConfig,
  type AgentConfigInit,
  AgentResponse,
  BaseAgent,
  type BaseAgentInit,
  Executor,
  type ExecutorLLMResponse,
  Handoff,
  HandoffResult,
  ResponseStatus,
  RunContext,
  RunState,
  type TokenUsage,
} from "../../../src/index.js";

type Dict = Record<string, unknown>;

export const runs = { numRuns: 15 } as const;

/** Model ids and token counts. */
export const modelId: fc.Arbitrary<string> = fc.stringMatching(/^[a-z]{2,8}\/[a-z0-9.-]{1,12}$/);
export const tokens: fc.Arbitrary<number> = fc.nat({ max: 10_000 });
/** Free text without control characters. */
export const words: fc.Arbitrary<string> = fc.stringMatching(/^[A-Za-z0-9 .,'-]{1,30}$/);

/** A tool call object with attribute access and toDict(), like an LLM ToolCall. */
export class FakeToolCall {
  type = "function";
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

type UsageDict = { prompt_tokens: number; completion_tokens: number; total_tokens: number };

export const usage = (prompt: number, completion: number): UsageDict => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  total_tokens: prompt + completion,
});

/** An LLM response the executor reads. */
export function resp(
  content: string | null,
  o: { toolCalls?: unknown[] | null; model?: string; prompt?: number; completion?: number } = {},
): ExecutorLLMResponse {
  return {
    content,
    tool_calls: o.toolCalls ?? null,
    usage: usage(o.prompt ?? 1, o.completion ?? 1),
    model: o.model ?? "m",
  };
}

/** A fake LLM client whose `chat` returns `responses` in order (then repeats the last). */
export function scriptedLlm(...responses: ExecutorLLMResponse[]): { chat: Mock } {
  let i = 0;
  return {
    chat: vi.fn(async () => {
      const r = responses[Math.min(i, responses.length - 1)];
      i += 1;
      return r;
    }),
  };
}

/** A fake LLM client computing each response from the call number (0-based) and options. */
export function llmFrom(
  fn: (i: number, messages: Dict[], options: Dict) => ExecutorLLMResponse | Promise<never>,
): { chat: Mock } {
  let i = 0;
  return { chat: vi.fn(async (messages: Dict[], options: Dict) => fn(i++, messages, options)) };
}

export const agent = (init: Partial<BaseAgentInit> = {}, config: AgentConfigInit = {}): BaseAgent =>
  new BaseAgent({
    name: "meter-agent",
    instructions: "answer",
    model: "configured-model",
    config: new AgentConfig(config),
    ...init,
  });

export const ctx = (maxTurns = 6, runId = "run-x"): RunContext =>
  new RunContext({ runId, maxTurns });

export function stateWith(...names: string[]): RunState {
  const rs = new RunState({ runId: "run-x" });
  for (const n of names) rs.pushAgent(n);
  return rs;
}

/** A router agent with handoffs to `targets`. */
export const router = (
  targets: string[],
  returnToParent = true,
  config: AgentConfigInit = {},
): BaseAgent =>
  new BaseAgent({
    name: "triage",
    instructions: "Route customer requests.",
    config: new AgentConfig(config),
    handoffs: targets.map(
      (t) => new Handoff({ targetAgent: t, description: `route to ${t}`, returnToParent }),
    ),
  });

/** A handoff tool call for `target` with JSON `args`. */
export const handoffTc = (target: string, args: Dict = {}, id = "tc"): FakeToolCall =>
  new FakeToolCall(id, `handoff_to_${target}`, JSON.stringify(args));

/**
 * Mimics HandoffExecutor: pushes the target, appends the hop to `handoffChain` (with the reason
 * and context the real one parses), and returns a successful child response.
 */
export function stubHandoff(
  o: { childUsage?: TokenUsage; content?: string; chain?: boolean } = {},
): {
  executeHandoff: Mock;
} {
  return {
    executeHandoff: vi.fn(
      async (
        src: BaseAgent,
        target: string,
        tc: unknown,
        _m: Dict[],
        _c: RunContext,
        rs: RunState,
      ) => {
        let args: Dict = {};
        try {
          args = JSON.parse((tc as FakeToolCall).function.arguments) as Dict;
        } catch {
          args = {};
        }
        rs.pushAgent(target);
        if (o.chain !== false) {
          rs.handoffChain.push({
            to_agent: target,
            reason: Object.hasOwn(args, "reason") ? args.reason : "Handoff requested",
            context: args.context ?? null,
          });
        }
        return new HandoffResult({
          handoffId: "h",
          fromAgent: src.name,
          toAgent: target,
          success: true,
          response: new AgentResponse({
            content: o.content ?? "specialist answer",
            agentName: target,
            status: ResponseStatus.SUCCESS,
            ...(o.childUsage ? { usage: o.childUsage } : {}),
          }),
        });
      },
    ),
  };
}

/** Run a fresh Executor over `llm` (and optional handlers) on one user message. */
export function runLoop(
  llm: { chat: Mock },
  a: BaseAgent,
  o: { context?: RunContext; state?: RunState; handoff?: unknown; toolHandler?: unknown } = {},
): Promise<AgentResponse> {
  const ex = new Executor({
    llmClient: llm,
    handoffExecutor: (o.handoff ?? null) as never,
    toolHandler: (o.toolHandler ?? null) as never,
  });
  return ex.executeLoop(
    a,
    [{ role: "user", content: "q" }],
    o.context ?? ctx(),
    o.state ?? stateWith(a.name),
  );
}
