// TS-only: the shared fake WorkflowRunner for workflow tests (spec 02 §5.2): ensureRecorder installs a
// real TraceRecorder, run() records one LLM step per sub-agent call and answers from a script,
// saveTurn / persistDecisionTrace / run calls are kept for assertions.
import { TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import {
  AgentResponse,
  BaseAgent,
  createRunContext,
  type RunContext,
  TokenUsage,
} from "../../../src/index.js";
import type { WorkflowRunner } from "../../../src/workflow/index.js";

type Dict = Record<string, unknown>;

/** A scripted answer: content, a thrown error, or a whole response. */
export type Reply = string | Error | AgentResponse;

export interface FakeWorkflowRunnerOptions {
  /** Answer for the `n`-th run call (default `${agent.name} output`). */
  reply?: (agent: BaseAgent, input: string, n: number) => Reply;
  /** ensureRecorder installs a recorder (tracing on). */
  trace?: boolean;
  checkpoint?: boolean;
  agents?: BaseAgent[];
  llmClient?: unknown;
}

export interface RunCall {
  agent: string;
  input: string;
  suppressSessionLog: boolean;
  metadata: Dict;
  context: RunContext | null;
}

export class FakeWorkflowRunner implements WorkflowRunner {
  readonly runs: RunCall[] = [];
  readonly turns: {
    sessionId: string;
    userMessage: string;
    assistantMessage: string;
    agent: unknown;
  }[] = [];
  readonly persisted: { context: RunContext; response: AgentResponse }[] = [];
  readonly registry: Map<string, BaseAgent> = new Map();
  llmClient: unknown;

  constructor(private readonly opts: FakeWorkflowRunnerOptions = {}) {
    for (const a of opts.agents ?? []) this.registry.set(a.name, a);
    this.llmClient = opts.llmClient ?? null;
  }

  ensureRecorder(context: RunContext, rootAgent: string, query = ""): boolean {
    if (!this.opts.trace || context.recorder != null) return false;
    context.recorder = new TraceRecorder(context.runId, rootAgent, query, {
      checkpoint: this.opts.checkpoint ?? true,
    });
    return true;
  }

  async persistDecisionTrace(context: RunContext, response: AgentResponse): Promise<void> {
    this.persisted.push({ context, response });
  }

  async saveTurn(
    sessionId: string,
    userMessage: string,
    assistantMessage: string,
    options: { agent?: BaseAgent | null } = {},
  ): Promise<void> {
    this.turns.push({ sessionId, userMessage, assistantMessage, agent: options.agent });
  }

  getAgent(name: string): BaseAgent | null {
    return this.registry.get(name) ?? null;
  }

  async run(
    agent: BaseAgent,
    input: string,
    options: { context?: RunContext | null } = {},
  ): Promise<AgentResponse> {
    const context = options.context ?? null;
    const n = this.runs.push({
      agent: agent.name,
      input,
      suppressSessionLog: context?.suppressSessionLog ?? false,
      metadata: { ...(context?.metadata ?? {}) },
      context,
    });
    const r = this.opts.reply ? this.opts.reply(agent, input, n - 1) : `${agent.name} output`;
    if (r instanceof Error) throw r;
    const resp =
      r instanceof AgentResponse
        ? r
        : new AgentResponse({
            content: r,
            agentName: agent.name,
            turnCount: 1,
            usage: new TokenUsage({ promptTokens: 3, completionTokens: 2, totalTokens: 5 }),
          });
    (context?.recorder as TraceRecorder | null | undefined)?.recordLlmCall(agent.name, 1, {
      output: resp.content ?? "",
      decision: "final_answer",
      agentStack: [agent.name],
      messagesSnapshot: [{ role: "user", content: input }],
    });
    return resp;
  }
}

/** A plain sub-agent. */
export const agent = (name: string): BaseAgent => new BaseAgent({ name, instructions: "x" });

/** A context with an optional session. */
export const context = (sessionId: string | null = null): RunContext =>
  createRunContext({ sessionId });

/** Agent names as BaseAgent accepts them. */
export const agentName: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/);
/** Free text with non-ASCII and astral characters. */
export const text: fc.Arbitrary<string> = fc.string({ unit: "grapheme", maxLength: 40 });
export const runs = { numRuns: 25 };
