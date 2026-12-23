// Small AgentRunner helpers (continuum/agent/runner.py): agent-kind checks, the circuit-open
// response, error wrapping and the max-turns partial response.
import { AgentError, getLogger, pyStr, settings } from "@shyftlabs/continuum-core";
import { checkpointEnabled, isTraceEnabled, TraceRecorder } from "@shyftlabs/continuum-trace";
import type { BaseAgent } from "../base.js";
import type { RouterConfig } from "../config-workflow.js";
import { AgentExecutionError, type MaxTurnsExceededError } from "../exceptions.js";
import type { SessionServiceClient } from "../services/session-service.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { isRouterAgent } from "../types/workflow.js";
import { CircuitBreakerOpen } from "../utils/circuit-breaker.js";

const logger = getLogger("continuum.agent.runner");

/** A RouterAgent as the model_tier path reads it. */
export type RouterLike = BaseAgent & { routerConfig: RouterConfig };

/** True for RouterAgent runs handled by the smart-layer model_tier path. */
export function isModelTierRouter(agent: BaseAgent): boolean {
  return (
    isRouterAgent(agent) &&
    Boolean(settings.smartLayerEnabled) &&
    (agent as RouterLike).routerConfig?.routingStrategy === "model_tier"
  );
}

/**
 * True when the agent carries its orchestration in `execute()`, looked up on the prototype chain
 * (not own properties, so a stray instance attribute does not count). The model_tier RouterAgent
 * is excluded: run() handles its routing itself.
 */
export function isWorkflowAgent(agent: BaseAgent): boolean {
  const proto = Object.getPrototypeOf(agent) as { execute?: unknown } | null;
  return typeof proto?.execute === "function" && !isModelTierRouter(agent);
}

/** The error response for an open circuit, or null when calls may proceed. */
export function checkCircuit(breaker: { check(): void }, agent: BaseAgent): AgentResponse | null {
  try {
    breaker.check();
    return null;
  } catch (e) {
    if (!(e instanceof CircuitBreakerOpen)) throw e;
    logger.error("Circuit breaker open for agent '%s': %s", agent.name, e);
    return new AgentResponse({
      content: `Service temporarily unavailable: ${pyStr(e)}`,
      agentName: agent.name,
      status: ResponseStatus.ERROR,
      error: pyStr(e),
      runArtifacts: { retry_after_s: e.remainingCooldown },
    });
  }
}

/** AgentErrors pass through; anything else is wrapped in AgentExecutionError. */
export function wrapRunError(e: unknown, agent: BaseAgent, ctx: RunContext): unknown {
  if (e instanceof AgentError) return e;
  return new AgentExecutionError(pyStr(e), {
    agentName: agent.name,
    runId: ctx.runId,
    traceId: ctx.traceId,
    originalError: e instanceof Error ? e : null,
  });
}

/** The partial response a max-turns stop carries (`e.partialResponse`). */
export function maxTurnsPartial(
  agent: BaseAgent,
  e: MaxTurnsExceededError,
  runState: RunState,
  ctx: RunContext,
): AgentResponse {
  return new AgentResponse({
    content: "",
    agentName: agent.name,
    status: ResponseStatus.MAX_TURNS_REACHED,
    error: pyStr(e),
    messages: runState.messages,
    runArtifacts: { stopped_reason: "max_turns", turns_used: e.currentTurn },
    traceId: ctx.traceId,
  });
}

/** `AgentRunner.saveTurn`: one user + assistant turn into an existing session. */
export async function saveTurn(
  sc: SessionServiceClient | null,
  sessionId: string,
  userMessage: string,
  assistantMessage: string,
  agent: BaseAgent | null = null,
): Promise<void> {
  if (!sc?.isEnabled) return;
  const mc = agent?.memoryConfig ?? null;
  for (const [role, content] of [
    ["user", userMessage],
    ["assistant", assistantMessage],
  ] as const) {
    await sc.addMessage(
      sessionId,
      { role, content },
      {
        agentId: agent ? agent.name : null,
        storeInMemory: Boolean(mc?.storeMemories),
        extractionPrompt: mc?.extractionPrompt ?? null,
        preStoreFilter: (mc?.preStoreFilter ?? null) as never,
        onStored: (mc?.onStored ?? null) as never,
      },
    );
  }
}

/** {@link AgentRunner.ensureRecorder}: create the run's decision-trace recorder if tracing is on. */
export function ensureRecorder(context: RunContext, rootAgent: string, query: string): boolean {
  if ((context.recorder ?? null) !== null) return false;
  if (!isTraceEnabled()) return false;
  context.recorder = new TraceRecorder(context.runId, rootAgent, query, {
    checkpoint: checkpointEnabled(),
  });
  return true;
}
