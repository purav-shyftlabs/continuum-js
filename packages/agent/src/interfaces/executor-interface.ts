// Port of continuum/agent/interfaces/executor_interface.py: contracts for execution components.
import type { BaseAgent } from "../base.js";
import type { AgentEvent, AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";

/** Interface for core execution logic. */
export interface IExecutor {
  /**
   * Execute the main conversation loop.
   *
   * Contract: implementations should publish the agent's data-label policy for the duration of the
   * loop so per-agent gating is correct across handoffs (the run switches agents, and each agent
   * may have a different `policyStore`). The shipped `Executor` does this via
   * `useActivePolicy(agent.policyStore, agent.name, context, () => ...)` from `@shyftlabs/continuum-core`.
   *
   * Omitting it is not a security hole — `AgentRunner.run`/`runStream` still publish the *entry*
   * agent's policy run-wide, so the gate still fires — but a handed-off agent's turns would then be
   * gated by the entry agent's policy rather than its own.
   */
  executeLoop(
    agent: BaseAgent,
    messages: Record<string, unknown>[],
    context: RunContext,
    runState: RunState,
    startTurn?: number,
  ): Promise<AgentResponse>;
}

/** Interface for streaming execution. */
export interface IStreamExecutor {
  /** Execute with streaming output. */
  executeStream(
    agent: BaseAgent,
    messages: Record<string, unknown>[],
    context: RunContext,
    runState: RunState,
  ): AsyncIterable<AgentEvent>;
}
