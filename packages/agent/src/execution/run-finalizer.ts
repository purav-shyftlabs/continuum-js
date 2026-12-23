// Port of continuum/agent/execution/run_finalizer.py: post-execution tasks (decision trace, output
// scanners, run state, session save, artifacts, metrics).
import {
  compareCodePoints,
  getLogger,
  logId,
  PyDateTime,
  pyStr,
  resolveActivePolicy,
} from "@shyftlabs/continuum-core";
import { getMetricsCollector } from "@shyftlabs/continuum-observability";
import type { ToolContextState } from "@shyftlabs/continuum-tools";
import {
  type DecisionTrace,
  getTraceStore,
  TraceDetail,
  traceDetail,
} from "@shyftlabs/continuum-trace";
import type { BaseAgent } from "../base.js";
import { signRunState } from "../runner/state-signature.js";
import type { ContextService } from "../services/context-service.js";
import type { SessionService } from "../services/session-service.js";
import { ResponseStatus, RunStatus } from "../types/enums.js";
import type { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { applyOutputScanners, lastUserPrompt } from "../utils/validation-utils.js";
import type { RunLifecycle } from "./run-lifecycle.js";

const logger = getLogger("continuum.agent.execution.run_finalizer");

type Dict = Record<string, unknown>;

/** The tool-executor surface the finalizer reads (artifacts and captured context state). */
export interface FinalizerToolExecutor {
  runArtifacts?: { isEmpty(): boolean; toDict(): Dict };
  contextState?: ToolContextState | null;
}

/** The trace recorder surface the finalizer reads (a `TraceRecorder`). */
interface TraceBuilder {
  buildTrace(o: {
    finalResponse?: string;
    status?: string;
    completedAt?: PyDateTime | null;
  }): DecisionTrace;
}

/** Constructor options of {@link RunFinalizer}. */
export interface RunFinalizerOptions {
  sessionService: SessionService;
  contextService: ContextService;
  lifecycle: RunLifecycle;
  toolExecutor?: FinalizerToolExecutor | null;
  /** The session client; session saves are skipped without one. */
  sessionClient?: unknown;
}

/** Handles post-execution tasks (session save, artifacts, metrics). */
export class RunFinalizer {
  private readonly _sessionService: SessionService;
  private readonly _contextService: ContextService;
  private readonly _lifecycle: RunLifecycle;
  private readonly _toolExecutor: FinalizerToolExecutor | null;
  private readonly _sessionClient: unknown;

  constructor(options: RunFinalizerOptions) {
    this._sessionService = options.sessionService;
    this._contextService = options.contextService;
    this._lifecycle = options.lifecycle;
    this._toolExecutor = options.toolExecutor ?? null;
    this._sessionClient = options.sessionClient ?? null;
  }

  /**
   * Complete post-execution tasks. `startTime` is the run's start in epoch milliseconds
   * (`Date.now()`). The decision trace is built BEFORE output scanners redact `response.content`,
   * so the trace stores the unredacted final answer (kept as in Python).
   */
  async finalize(
    agent: BaseAgent,
    context: RunContext,
    runState: RunState,
    response: AgentResponse,
    userMessageIndex: number,
    toolContextState: ToolContextState | null,
    startTime: number,
    messages: Dict[] | null = null,
  ): Promise<void> {
    const metrics = getMetricsCollector();

    response.runId = context.runId;
    response.latencyMs = Math.trunc(Date.now() - startTime);
    response.traceId = context.traceId;
    // Workflow agents bypass runner.run(), so agent_stack is always the right source.
    response.agentsUsed = [...new Set(runState.agentStack)];
    response.handoffChain = runState.handoffChain.map((h) => (h.to_agent ?? "") as string);

    this.attachRunArtifacts(agent, response);
    await this._finalizeDecisionTrace(context, response);

    // Output scanners redact response.content before it is saved or returned; fail-open.
    if (agent.config?.outputScanners?.length && response.content) {
      response.content = applyOutputScanners(agent, lastUserPrompt(messages), response.content);
    }

    // TS-only: a paused run keeps what resume needs, and saves no session turn until it completes.
    const paused = response.interrupted === true;
    runState.status = paused ? RunStatus.WAITING_FOR_TOOL : RunStatus.COMPLETED;
    if (paused) {
      runState.metadata.resume = {
        user_message_index: userMessageIndex,
        conversation_id: context.conversationId,
        data_labels: [...context.dataLabels].sort(compareCodePoints),
      };
    }
    await this._contextService.saveRunState(runState);
    if (paused) {
      const state = JSON.parse(JSON.stringify(runState.toDict())) as Dict;
      const secret = this._contextService.runStateSecret;
      response.runState = secret ? signRunState(state, secret) : state;
    }

    const [, updatedContextState] = this.trackMcpSession(agent, context);

    if (!paused && response.status !== ResponseStatus.MAX_TURNS_REACHED) {
      await this.saveSessionData(
        agent,
        context,
        userMessageIndex,
        toolContextState,
        updatedContextState,
        messages,
      );
    }

    metrics.recordLatency("agent_run_e2e", Date.now() - startTime, {
      agent_name: agent.name,
      run_id: context.runId,
    });
    if (response.usage) {
      metrics._addTokenUsage("agent_run", {
        prompt_tokens: response.usage.promptTokens || 0,
        completion_tokens: response.usage.completionTokens || 0,
        model: agent.model,
      });
    }

    await this._lifecycle.reportMetrics(context, metrics);
    await this._lifecycle.endTrace(agent, context, response, runState.ownsTrace);
  }

  /**
   * Build, persist and (per detail level) attach the decision trace. Only the top-level run
   * finalizes: sub-agents share the recorder but suppress their session log.
   */
  async _finalizeDecisionTrace(context: RunContext, response: AgentResponse): Promise<void> {
    if (context.recorder === null || context.recorder === undefined) return;
    if (context.suppressSessionLog) return;
    await this.persistDecisionTrace(context, response);
  }

  /**
   * Build + persist + (per detail) attach the trace, ignoring the suppress-session-log guard.
   * Workflow orchestrators call this once at the top level. Best-effort: never throws.
   */
  async persistDecisionTrace(context: RunContext, response: AgentResponse): Promise<void> {
    const recorder = context.recorder as TraceBuilder | null | undefined;
    if (recorder === null || recorder === undefined) return;
    try {
      let trace = recorder.buildTrace({
        finalResponse: response.content || "",
        status: response.status,
        completedAt: PyDateTime.now(),
      });
      trace = RunFinalizer._gateDecisionTrace(trace);
      await getTraceStore().save(trace);
      const detail = traceDetail();
      if (detail !== TraceDetail.OFF) response.decisionTrace = trace.toDict(detail);
    } catch (e) {
      logger.warning("Decision trace finalization failed (ignored): %s", e);
    }
  }

  /**
   * Redact trace content when the run's data labels deny `telemetry` (the decision trace is a
   * persistence sink like Langfuse). Reads the ambient run policy; returns a content-redacted copy
   * on deny, else the trace unchanged.
   */
  static _gateDecisionTrace(trace: DecisionTrace): DecisionTrace {
    const [store, subject, labels] = resolveActivePolicy(null, null, null);
    if (store === null || subject === null || !labels || labels.size === 0) return trace;
    const decision = store.check([subject, ...[...labels].sort(compareCodePoints)], "telemetry");
    if (decision.allowed) return trace;
    return trace.redactedCopy(decision.policyName);
  }

  /** Shared error handling for run() and runStream(). */
  async handleError(
    agent: BaseAgent,
    context: RunContext,
    runState: RunState,
    error: unknown,
    _startTime: number,
  ): Promise<void> {
    const metrics = getMetricsCollector();
    metrics.trackError("agent_run", error as Error, {
      agent_name: agent.name,
      run_id: context.runId,
    });

    runState.status = RunStatus.FAILED;
    runState.metadata.error = pyStr(error);
    await this._contextService.saveRunState(runState);

    if (agent.onError) agent.onError(agent, error as Error, { context });

    await this._lifecycle.reportMetrics(context, metrics);
    await this._lifecycle.reportError(agent, context, error, runState, runState.ownsTrace);
  }

  /** Attach MCP artifacts to the response, merged with existing ones (e.g. model_tier routing). */
  attachRunArtifacts(agent: BaseAgent, response: AgentResponse): void {
    const merged: Dict = { ...(response.runArtifacts ?? {}) };
    const agentExec = agent.toolExecutor as FinalizerToolExecutor | null;
    const run = agentExec?.runArtifacts ?? this._toolExecutor?.runArtifacts;
    let artifacts: Dict | null = null;
    if (run && !run.isEmpty()) artifacts = run.toDict();
    if (artifacts && Object.keys(artifacts).length > 0) {
      Object.assign(merged, artifacts);
      logger.debug(
        "Attached %s artifacts to response",
        ((artifacts.tool_artifacts as unknown[] | undefined) ?? []).length,
      );
    }
    response.runArtifacts = Object.keys(merged).length > 0 ? merged : null;
  }

  /** Track the MCP session from the tool executors; returns `[mcpSessionId, contextState]`. */
  trackMcpSession(agent: BaseAgent, context: RunContext): [string | null, ToolContextState | null] {
    let updated: ToolContextState | null = null;
    let mcpSessionId: string | null = null;
    const agentExec = agent.toolExecutor as FinalizerToolExecutor | null;
    if (agentExec && "contextState" in agentExec) {
      updated = agentExec.contextState ?? null;
      logger.debug("Using agent.tool_executor.context_state");
    } else if (this._toolExecutor && "contextState" in this._toolExecutor) {
      updated = this._toolExecutor.contextState ?? null;
      logger.debug("Using self._tool_executor.context_state");
    }

    if (updated) {
      const namespaces = updated.getAllNamespaces();
      logger.debug("Checking %s namespaces for MCP session_id: %s", namespaces.length, namespaces);
      for (const namespace of namespaces) {
        const captured = updated.get(namespace, "session_id");
        if (captured) {
          mcpSessionId = captured as string;
          const original = context.sessionId;
          if (mcpSessionId !== original) {
            logger.debug(
              "Found MCP session_id (namespace=%s): %s (our session: %s)",
              namespace,
              logId(mcpSessionId),
              original ? logId(original) : "None",
            );
          }
          break;
        }
      }
    } else {
      logger.debug("No context_state found on tool executors");
    }
    return [mcpSessionId, updated];
  }

  /** Save messages and tool context to the session. */
  async saveSessionData(
    agent: BaseAgent,
    context: RunContext,
    userMessageIndex: number,
    toolContextState: ToolContextState | null,
    updatedContextState: ToolContextState | null,
    messages: Dict[] | null = null,
  ): Promise<void> {
    const sessionId = context.sessionId;
    if (
      !(
        agent.config.logToSession &&
        !context.suppressSessionLog &&
        sessionId &&
        this._sessionClient
      )
    ) {
      return;
    }
    try {
      await this._sessionService.saveMessages(agent, messages || [], userMessageIndex, sessionId, {
        traceId: context.traceId,
        toolExecutionSummary: (context.metadata.tool_execution_summary as Dict | undefined) ?? null,
        runId: context.runId,
        disableMemory: context.disableMemoryWrites,
        dataLabels: context.dataLabels,
      });
    } catch (e) {
      logger.warning("Failed to save messages to session: %s", e);
    }

    const finalState = updatedContextState || toolContextState;
    if (finalState && !finalState.isEmpty()) {
      try {
        await this._sessionService.saveToolContextState(sessionId, finalState, context.traceId);
        logger.debug("Saved tool context to session %s", logId(sessionId));
      } catch (e) {
        logger.warning("Failed to save tool context: %s", e);
      }
    }
  }
}
