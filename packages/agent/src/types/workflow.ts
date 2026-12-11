// TerminationConfig (loops) and Route (RouterAgent) of continuum/agent/types.py.
import { pyFloatRepr } from "@shyftlabs/continuum-core";
import { orDefault, pyError } from "../utils/py-compat.js";
import { TerminationType } from "./enums.js";
import type { Condition } from "./handoff.js";

/** A custom loop-termination check: `(output, messages) => done`. */
export type TerminationCondition = (output: string, messages: Record<string, unknown>[]) => boolean;

/** Constructor fields of {@link TerminationConfig}. */
export interface TerminationConfigInit {
  type?: TerminationType;
  decisionPrompt?: string;
  decisionTemperature?: number | null;
  decisionMaxTokens?: number | null;
  toolName?: string | null;
  pattern?: string | null;
  condition?: TerminationCondition | null;
  systemOneBackend?: string | null;
  systemOneThreshold?: number;
  maxIterations?: number;
}

/** Configuration for loop termination: defines when a LoopAgent should stop iterating. */
export class TerminationConfig {
  type: TerminationType;
  /** For LLM_DECISION: prompt for the LLM to decide. */
  decisionPrompt: string;
  /** For LLM_DECISION: temperature for the completion-check call (`null` omits it). */
  decisionTemperature: number | null;
  /**
   * For LLM_DECISION: max_tokens for the completion-check call. `null` = the normal LLM default (a
   * small cap on a reasoning model leaves an empty reply, read as CONTINUE).
   */
  decisionMaxTokens: number | null;
  /** For TOOL_CALL: tool name that triggers termination. */
  toolName: string | null;
  /** For OUTPUT_MATCH: pattern to match. */
  pattern: string | null;
  /** For CUSTOM: returns true when done. */
  condition: TerminationCondition | null;
  /** For SYSTEM_ONE_CLASSIFIER: this loop's backend spec (`null` uses the default). */
  systemOneBackend: string | null;
  /** For SYSTEM_ONE_CLASSIFIER: the P(complete) at which the loop stops, in (0, 1]. */
  systemOneThreshold: number;
  /** Max iterations (safety limit). */
  maxIterations: number;

  constructor(init: TerminationConfigInit = {}) {
    this.type = init.type ?? TerminationType.LLM_DECISION;
    this.decisionPrompt =
      init.decisionPrompt ??
      "Is the task complete? Respond with 'COMPLETE' if done, or 'CONTINUE' if more work is needed.";
    this.decisionTemperature = orDefault(init.decisionTemperature, 0.1);
    this.decisionMaxTokens = init.decisionMaxTokens ?? null;
    this.toolName = init.toolName ?? null;
    this.pattern = init.pattern ?? null;
    this.condition = init.condition ?? null;
    this.systemOneBackend = init.systemOneBackend ?? null;
    this.systemOneThreshold = init.systemOneThreshold ?? 0.5;
    this.maxIterations = init.maxIterations ?? 10;
    const t = this.systemOneThreshold;
    if (!(t > 0 && t <= 1)) {
      // The threshold is a Python float, so it prints as one (`2.0`, `nan`).
      throw pyError("ValueError", `system_one_threshold must be in (0, 1], got ${pyFloatRepr(t)}`);
    }
  }
}

/** Constructor fields of {@link Route}. */
export interface RouteInit {
  agentName: string;
  /** Description for LLM routing. */
  description: string;
  condition?: Condition;
  /** Higher priority routes are checked first (rule selection order). */
  priority?: number;
  /** Request dispatch priority stamped on RunContext (1-10, default 5). */
  dispatchPriority?: number;
}

/** A route definition for RouterAgent: maps conditions to target agents. */
export class Route {
  agentName: string;
  description: string;
  condition: Condition;
  priority: number;
  dispatchPriority: number;

  constructor(init: RouteInit) {
    this.agentName = init.agentName;
    this.description = init.description;
    this.condition = init.condition ?? null;
    this.priority = init.priority ?? 0;
    this.dispatchPriority = init.dispatchPriority ?? 5;
  }

  /** Convert to dictionary; a callable condition renders as `<function name>` (Python `str(fn)`). */
  toDict(): Record<string, unknown> {
    const c = this.condition;
    return {
      agent_name: this.agentName,
      description: this.description,
      condition: typeof c === "function" ? `<function ${c.name || "<lambda>"}>` : c,
      priority: this.priority,
      dispatch_priority: this.dispatchPriority,
    };
  }
}

/**
 * Brand RouterAgent instances carry (spec 01 §4.6): the runner detects the model_tier router by
 * this symbol instead of `instanceof`, so it never imports the workflow module (ESM cycle).
 * RouterAgent.prototype carries `[ROUTER_AGENT] = true` (workflow/router.ts).
 */
export const ROUTER_AGENT: unique symbol = Symbol.for("continuum.RouterAgent");

/** True for a RouterAgent (an object carrying the {@link ROUTER_AGENT} brand). */
export function isRouterAgent(x: unknown): boolean {
  return (x as { [ROUTER_AGENT]?: unknown } | null)?.[ROUTER_AGENT] === true;
}
