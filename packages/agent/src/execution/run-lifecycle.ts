// Port of continuum/agent/execution/run_lifecycle.py: trace creation, ending, error reporting and
// metrics for one run. Only the run that created the trace (owns it) updates and clears it.
import { getLogger, pySlice, pyStr } from "@shyftlabs/continuum-core";
import {
  clearTraceContext,
  getCurrentTraceClient,
  getCurrentTraceId,
  isObservabilityDeferred,
  type MetricsCollector,
  type ObservationClient,
  observabilityReady,
  observe,
  redactForTelemetry,
  reportError,
  setTraceContext,
  Trace,
  TraceData,
  TracingManager,
  truncateData,
} from "@shyftlabs/continuum-observability";
import type { BaseAgent } from "../base.js";
import type { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { tcName } from "../utils/tool-call.js";

const logger = getLogger("continuum.agent.execution.run_lifecycle");

type Dict = Record<string, unknown>;

/** The Langfuse trace client a run reports to. */
const traceOf = (context: RunContext): ObservationClient | null =>
  (context.langfuseTrace as ObservationClient | null | undefined) ?? null;

/**
 * Set the run's trace context in the caller's async context. A context var set inside an awaited
 * async function (startTrace inside prepareRun) does not flow back to the awaiting caller in JS as
 * it does for a Python coroutine, so run()/runStream() re-bind it after prepareRun.
 */
export function bindTraceContext(agent: BaseAgent, context: RunContext): void {
  setTraceContext({
    trace_id: context.traceId,
    trace_client: traceOf(context),
    user_id: context.userId,
    session_id: context.sessionId,
    agent_name: agent.name,
    run_id: context.runId,
  });
}

/** Manages the lifecycle of an agent run (trace start/end, metrics). */
export class RunLifecycle {
  /**
   * Create the trace and set the trace context for the run. Returns true only if this call
   * CREATED a trace (the caller then owns its teardown); false when it reused an ambient parent
   * trace, so a nested run does not clear the shared trace, and false on failure.
   * `traceMetadata` (TS-only) adds keys to a created trace's metadata (fork lineage).
   */
  async startTrace(
    agent: BaseAgent,
    context: RunContext,
    _runState: RunState | null,
    inputPreview = "",
    traceMetadata: Dict = {},
  ): Promise<boolean> {
    let ownsTrace = false;
    try {
      // TS-only: a provider whose `langfuse` import was still pending is created now, so the
      // first run after static imports is traced too. Conditional: when nothing is pending the
      // context is still bound before this method's first await, which prepareRun relies on.
      if (isObservabilityDeferred()) await observabilityReady();
      const existingTraceId = getCurrentTraceId();
      if (existingTraceId) {
        context.traceId = existingTraceId;
        const traceClient = getCurrentTraceClient();
        if (traceClient) context.langfuseTrace = traceClient;
        logger.debug("Using existing trace context: %s", existingTraceId);
      } else if (!context.traceId) {
        const trace = new TracingManager().createTrace(`agent-run-${agent.name}`, {
          user_id: context.userId,
          session_id: context.sessionId,
          input: truncateData(
            redactForTelemetry(
              { query: pySlice(inputPreview, 0, 500) },
              { policyStore: agent.policyStore, subject: agent.name, labels: context.dataLabels },
            ),
          ),
          metadata: {
            run_id: context.runId,
            agent_name: agent.name,
            model: agent.model,
            max_turns: context.maxTurns,
            ...traceMetadata,
          },
          tags: [...context.tags, ...agent.tags],
        });
        if (trace) {
          context.traceId = trace.id;
          context.langfuseTrace = trace.langfuseTrace;
          ownsTrace = true;
        }
      }
      bindTraceContext(agent, context);
      logger.debug("Trace context set: trace_id=%s (owns=%s)", context.traceId, ownsTrace);
    } catch (e) {
      logger.warning("Failed to set trace context: %s", e);
    }
    return ownsTrace;
  }

  /**
   * Update the trace with the final output and clear the trace context — owners only, so a
   * nested run leaves the shared parent trace intact.
   */
  async endTrace(
    agent: BaseAgent,
    context: RunContext,
    response: AgentResponse,
    ownsTrace = true,
  ): Promise<void> {
    if (!ownsTrace) return;
    try {
      const trace = traceOf(context);
      if (trace) {
        try {
          trace.update({
            output: truncateData(
              redactForTelemetry(
                {
                  response: response.content ? pySlice(response.content, 0, 1000) : null,
                  status: response.status,
                },
                { policyStore: agent.policyStore, subject: agent.name, labels: context.dataLabels },
              ),
            ),
            metadata: {
              run_id: context.runId,
              agent_name: agent.name,
              status: response.status,
              turn_count: response.turnCount,
              latency_ms: response.latencyMs,
              agents_used: response.agentsUsed,
              handoff_chain: response.handoffChain,
              usage: response.usage ? response.usage.toDict() : {},
            },
          });
        } catch (e) {
          logger.debug("Failed to update trace: %s", e);
        }
      }
      clearTraceContext();
      logger.debug("Trace context cleared for trace_id=%s", context.traceId);
    } catch (e) {
      logger.warning("Failed to trace run end: %s", e);
      try {
        clearTraceContext();
      } catch {
        // best effort
      }
    }
  }

  /**
   * Report an error to the current trace (as an event, so a failing workflow step surfaces on the
   * request trace). Only the owner marks the whole trace ERROR and clears the trace context.
   */
  async reportError(
    agent: BaseAgent,
    context: RunContext,
    error: unknown,
    runState: RunState | null = null,
    ownsTrace = true,
  ): Promise<void> {
    try {
      const errorMetadata: Dict = {
        run_id: context.runId,
        agent_name: agent.name,
        error_type: errorTypeName(error),
        error_message: pySlice(pyStr(error), 0, 500),
        session_id: context.sessionId,
        user_id: context.userId,
      };
      if (runState) {
        Object.assign(errorMetadata, {
          current_turn: runState.turnCount,
          agent_stack: runState.agentStack,
          handoff_chain: runState.handoffChain.map((h) => h.to_agent ?? null),
          status: runState.status ? runState.status : "unknown",
        });
      }
      if (agent.tools.length > 0) {
        errorMetadata.available_tools = agent.tools.slice(0, 10).map((t) => tcName(t));
      }
      reportError(error, {
        context: "agent_run",
        trace_id: context.traceId,
        user_id: context.userId,
        session_id: context.sessionId,
        metadata: errorMetadata,
      });
      if (ownsTrace) {
        const trace = traceOf(context);
        if (trace) {
          try {
            trace.update({
              output: { error: pySlice(pyStr(error), 0, 500) },
              level: "ERROR",
              statusMessage: pySlice(pyStr(error), 0, 200),
            });
          } catch {
            // best effort
          }
        }
        clearTraceContext();
      }
    } catch (e) {
      logger.warning("Failed to trace run error: %s", e);
      if (ownsTrace) {
        try {
          clearTraceContext();
        } catch {
          // best effort
        }
      }
    }
  }

  /** Report collected metrics to the Langfuse trace. */
  async reportMetrics(context: RunContext, metrics: MetricsCollector): Promise<void> {
    try {
      const trace = traceOf(context);
      if (trace) {
        // Python passes the raw Langfuse v2 client (keyword args); the JS SDK takes one body object,
        // so the positional `score(name, value)` / `event(name, opts)` calls go through `Trace`.
        metrics.reportToTrace(new Trace(trace, TraceData({ name: "context-trace" })));
        logger.debug("Metrics reported to trace: %s", context.traceId);
      }
    } catch (e) {
      logger.warning("Failed to report metrics to trace: %s", e);
    }
  }
}

/** Python `type(error).__name__`. */
function errorTypeName(e: unknown): string {
  if (e instanceof Error) return e.name && e.name !== "Error" ? e.name : e.constructor.name;
  return (e as object | null)?.constructor?.name ?? "NoneType";
}

// argNames/defaults: Python's parameter names, so span inputs are keyed like the Python trace.
RunLifecycle.prototype.endTrace = observe({
  name: "trace_run_end",
  captureOutput: false,
  argNames: ["agent", "context", "response", "owns_trace"],
  defaults: { owns_trace: true },
})(RunLifecycle.prototype.endTrace);
RunLifecycle.prototype.reportError = observe({
  name: "trace_run_error",
  captureOutput: false,
  argNames: ["agent", "context", "error", "run_state", "owns_trace"],
  defaults: { run_state: null, owns_trace: true },
})(RunLifecycle.prototype.reportError);
RunLifecycle.prototype.reportMetrics = observe({
  name: "report_metrics",
  captureOutput: false,
  argNames: ["context", "metrics"],
})(RunLifecycle.prototype.reportMetrics);
