// createPlannerAgent (continuum/agent/workflow/planner.py `create_planner_agent`), split from
// planner.ts to keep it under 500 lines.
import type { BaseAgent } from "../base.js";
import { PlanningConfig } from "../config-workflow.js";
import { FailStrategy } from "../types/enums.js";
import { pyError } from "../utils/py-compat.js";
import { PlannerAgent } from "./planner.js";

/** Options of {@link createPlannerAgent}. */
export interface CreatePlannerAgentOptions {
  /** Single worker agent (single-agent mode). */
  agent?: BaseAgent | null;
  /** Pool of specialist agents (agent-pool mode). */
  agents?: BaseAgent[] | null;
  instructions?: string;
  /** Maximum agent executions (replan checks do not count). Default 10. */
  maxSteps?: number;
  enableReplanning?: boolean;
  /** Default true. */
  replanOnFailure?: boolean;
  planningModel?: string | null;
  failStrategy?: FailStrategy;
  /** Raise when the plan names an agent outside the pool. */
  strictAgentPool?: boolean;
  memoryAgent?: BaseAgent | null;
}

/** Factory function to create a planner agent (choose `agent` or `agents`). */
export function createPlannerAgent(
  name: string,
  options: CreatePlannerAgentOptions = {},
): PlannerAgent {
  const { agent = null, agents = null } = options;
  const pool = agents ?? [];
  if (!agent && pool.length === 0) {
    throw pyError(
      "ValueError",
      "create_planner_agent requires either 'agent' (single-agent mode) or 'agents' (agent-pool mode)",
    );
  }
  if (agent && pool.length > 0) {
    throw pyError(
      "ValueError",
      "create_planner_agent accepts either 'agent' or 'agents', not both",
    );
  }
  return new PlannerAgent({
    name,
    instructions:
      options.instructions ?? "You are a planning agent that decomposes goals into steps.",
    agent,
    agents: pool,
    memoryAgent: options.memoryAgent ?? null,
    planningConfig: new PlanningConfig({
      maxSteps: options.maxSteps ?? 10,
      enableReplanning: options.enableReplanning ?? false,
      replanOnFailure: options.replanOnFailure ?? true,
      planningModel: options.planningModel ?? null,
      failStrategy: options.failStrategy ?? FailStrategy.FAIL_FAST,
      strictAgentPool: options.strictAgentPool ?? false,
    }),
  });
}
