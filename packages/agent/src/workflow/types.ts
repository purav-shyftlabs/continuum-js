// The AgentRunner surface workflow orchestrators drive (spec 02 §1.3): Python duck-types the runner,
// so this interface lets tests pass a fake. AgentRunner satisfies it structurally; workflow modules
// import it (and the runner) as types only, which keeps the runner -> workflow ESM graph acyclic.
import type { DecisionTrace } from "@shyftlabs/continuum-trace";
import type { BaseAgent } from "../base.js";
import type { SmartLayerLlmClient } from "../smart-layer/classifier.js";
import type { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";

/** What a workflow `execute()` / `resumeFrom()` calls on its runner. */
export interface WorkflowRunner {
  /** Run a sub-agent (Python `runner.run(agent=..., input=..., context=...)`). */
  run(
    agent: BaseAgent,
    input: string,
    options?: { context?: RunContext | null },
  ): Promise<AgentResponse>;
  /** Install a decision-trace recorder on `context` if none exists; true when this call created it. */
  ensureRecorder(context: RunContext, rootAgent: string, query?: string): boolean;
  /** Finalize and persist the trace a workflow owns. */
  persistDecisionTrace(context: RunContext, response: AgentResponse): Promise<void>;
  /** Save exactly one conversation turn to the session. */
  saveTurn(
    sessionId: string,
    userMessage: string,
    assistantMessage: string,
    options?: { agent?: BaseAgent | null },
  ): Promise<void>;
  /** Registered agent by name (optional: Python checks `hasattr(runner, "get_agent")`). */
  getAgent?(name: string): BaseAgent | null;
  /** The runner's LLM client (orchestrators' own coordination calls). */
  readonly llmClient?: unknown;
}

/** The chat surface orchestrators call for their own LLM decisions. */
export type WorkflowLlmClient = SmartLayerLlmClient;

/** Arguments of a workflow's `resumeFrom` (Python keyword-only arguments). */
export interface WorkflowResumeOptions {
  parentTrace: DecisionTrace;
  fromStep: string;
  override: Record<string, unknown> | null;
  runner: WorkflowRunner;
  context: RunContext;
}
