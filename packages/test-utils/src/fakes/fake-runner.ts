// The FakeRunner copied across tests/unit/agent/trace/test_trace_fork_*.py, consolidated once.
import type { AgentResponse } from "../pending.js";

// shortcut: structural stand-ins for TraceRecorder / RunContext (02, 01); import the real types then.
export interface RecorderLike {
  trace: unknown;
  recordLlmCall(
    agentName: string,
    turn: number,
    opts: { output: string; agentStack: string[]; messagesSnapshot: unknown[] },
  ): string;
}
export interface RunContextLike {
  runId: string;
  recorder: RecorderLike | null;
}

export interface FakeRunnerOptions {
  /** Builds the checkpoint recorder `ensureRecorder` installs; without it `ensureRecorder` returns false. */
  makeRecorder?: (runId: string, rootAgent: unknown, query: string) => RecorderLike;
  /** Install a new recorder even when the context already has one (loop/reflection/supervised copies). */
  replaceRecorder?: boolean;
  /** Content returned per agent name; default `${name} output`. */
  responses?: Record<string, string>;
  /** Zero-based `run` call index that throws instead of answering. */
  failOnStage?: number;
}

/** Runner stub: records one LLM step per `run` into the context's recorder and answers deterministically. */
export class FakeRunner {
  readonly runs: string[] = [];
  readonly persisted: { trace?: unknown } = {};
  readonly turns: Record<string, unknown>[] = [];

  constructor(private readonly opts: FakeRunnerOptions = {}) {}

  ensureRecorder(context: RunContextLike, rootAgent: unknown, query = ""): boolean {
    const { makeRecorder, replaceRecorder } = this.opts;
    if (!makeRecorder || (context.recorder !== null && !replaceRecorder)) return false;
    context.recorder = makeRecorder(context.runId, rootAgent, query);
    return true;
  }

  async persistDecisionTrace(context: RunContextLike, _result: unknown): Promise<void> {
    this.persisted.trace = context.recorder?.trace;
  }

  async saveTurn(kwargs: Record<string, unknown>): Promise<void> {
    this.turns.push(kwargs);
  }

  async run({
    agent,
    input,
    context,
  }: {
    agent: { name: string };
    input: string;
    context: RunContextLike;
  }): Promise<AgentResponse> {
    const stage = this.runs.push(agent.name) - 1;
    if (stage === this.opts.failOnStage) throw new Error(`FakeRunner failed on stage ${stage}`);
    const content = this.opts.responses?.[agent.name] ?? `${agent.name} output`;
    context.recorder?.recordLlmCall(agent.name, 1, {
      output: content,
      agentStack: [agent.name],
      messagesSnapshot: [{ role: "user", content: input }],
    });
    return { content, agentName: agent.name, status: "success" };
  }
}
