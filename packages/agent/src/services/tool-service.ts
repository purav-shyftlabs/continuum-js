// Port of continuum/agent/services/tool_service.py: tool execution with the tool-attention gate,
// provenance tainting, the agent -> global executor fallback and parallel batches.
import {
  compareCodePoints,
  getLogger,
  logContent,
  pyJsonDumps,
  pyJsonLoads,
  pyRound,
  pySlice,
  pyStr,
} from "@shyftlabs/continuum-core";
import type { ToolCall, ToolCallInput } from "@shyftlabs/continuum-llm";
import { getMetricsCollector, SpanScope, truncateData } from "@shyftlabs/continuum-observability";
import { AgentToolError, type ToolExecutor } from "@shyftlabs/continuum-tools";
import { approvalForCall } from "../approval-interrupt.js";
import type { BaseAgent } from "../base.js";
import type { RunnerConfig } from "../config.js";
import type { IToolService } from "../interfaces/service-interface.js";
import type { RunContext } from "../types/run-context.js";
import type { ToolExecutionSummary } from "../types/tool-summary.js";
import { messageToDict } from "../utils/message-utils.js";
import { tcId } from "../utils/tool-call.js";
import { resolveToolDataLabels, warnOnUnresolvableDataLabels } from "./tool-labels.js";

export {
  __resetToolServiceWarningsForTests,
  matchingRegistryKeys,
  resolveToolDataLabels,
} from "./tool-labels.js";

const logger = getLogger("continuum.agent.services.tool_service");

type Dict = Record<string, unknown>;

/** What one tool call did (Python's `execution_metadata` dict). */
export type ToolExecMetadata = {
  tool_name: string;
  latency_ms: number;
  server_name: string | null;
  success: boolean;
  error: string | null;
};

/** The executor calls this service makes (a `ToolExecutor` or anything of that shape). */
export type ToolServiceExecutor = Pick<ToolExecutor, "executeToolCalls"> & {
  /** Tool name -> `[server, tool]` (the ToolExecutor's Map, or a plain record). */
  toolRegistry?:
    | Map<string, readonly [{ name?: string | null }, unknown]>
    | Record<string, unknown>
    | null;
};

/** Options of {@link ToolService}. */
export interface ToolServiceOptions {
  /** The global (fallback) tool executor. */
  toolExecutor?: ToolServiceExecutor | null;
  config?: RunnerConfig | null;
}

/** The server name a registry entry `[server, tool]` belongs to, if the tool is registered. */
function serverNameOf(
  registry: ToolServiceExecutor["toolRegistry"],
  name: string,
): string | null | undefined {
  if (!registry) return undefined;
  const entry =
    registry instanceof Map
      ? registry.get(name)
      : Object.hasOwn(registry, name)
        ? registry[name]
        : undefined;
  if (entry === undefined) return undefined;
  return ((entry as [{ name?: string | null }, unknown])[0].name ?? null) as string | null;
}

/** The function name of a tool call, `fallback` when it has none (Python `.get("name", ...)`). */
const nameOr = (tc: unknown, fallback: string): string =>
  ((tc as { function?: { name?: string } } | null)?.function?.name as string | undefined) ??
  fallback;

/** A tiny `asyncio.Semaphore` + `gather`: runs `fns` at most `limit` at a time, results in order. */
async function gatherLimited<T>(fns: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(fns.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < fns.length) {
      const i = next++;
      results[i] = await (fns[i] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, fns.length)) }, worker));
  return results;
}

/** Service for tool execution: single calls and batches, optionally in parallel. */
export class ToolService implements IToolService {
  private readonly _toolExecutor: ToolServiceExecutor | null;
  private readonly _config: RunnerConfig | null;

  constructor(options: ToolServiceOptions = {}) {
    this._toolExecutor = options.toolExecutor ?? null;
    this._config = options.config ?? null;
  }

  /** The global tool executor, if any. */
  get toolExecutor(): ToolServiceExecutor | null {
    return this._toolExecutor;
  }

  /**
   * Execute a single tool call with tracing and metrics. Returns the tool result message and the
   * execution metadata (`tool_name`, `latency_ms`, `server_name`, `success`, `error`).
   */
  async executeToolCall(
    agent: BaseAgent,
    toolCall: ToolCallInput,
    context: RunContext,
  ): Promise<[Dict, ToolExecMetadata]> {
    const toolName = nameOr(toolCall, "");
    const rawArgs: unknown =
      (toolCall as { function?: { arguments?: unknown } }).function?.arguments ?? "{}";
    const toolCallId = tcId(toolCall);
    let toolArgs: unknown = rawArgs;
    if (typeof rawArgs === "string") {
      try {
        toolArgs = pyJsonLoads(rawArgs);
      } catch (e) {
        logger.warning(
          "Malformed JSON in tool arguments for '%s': %s. Raw args: %s. Proceeding with empty args.",
          toolName,
          e,
          logContent(rawArgs),
        );
        toolArgs = {};
      }
    }

    // Hallucination gate: with tool attention active, a tool not promoted this turn gets a
    // structured error so the LLM can recover by choosing an available tool.
    const meta = context.metadata;
    const promoted =
      meta && Object.keys(meta).length > 0
        ? (meta.promoted_tools as Iterable<string> | undefined)
        : undefined;
    if (promoted != null && ![...promoted].includes(toolName)) {
      const available = [...promoted].sort(compareCodePoints);
      logger.warning("tool-attention gate: '%s' not in promoted set %s", toolName, available);
      const content = pyJsonDumps({
        error: "tool_not_available",
        message: `Tool '${toolName}' is not available for this turn.`,
        available,
      });
      return [
        { role: "tool", tool_call_id: toolCallId, content },
        {
          tool_name: toolName,
          latency_ms: 0.0,
          server_name: null,
          success: false,
          error: "tool_not_in_promoted_set",
        },
      ];
    }

    const start = performance.now();
    const metrics = getMetricsCollector();
    const execMetadata: ToolExecMetadata = {
      tool_name: toolName,
      latency_ms: 0.0,
      server_name: null,
      success: false,
      error: null,
    };
    const scope = new SpanScope(`tool.${toolName}`, {
      input: truncateData({ tool_name: toolName, tool_call_id: toolCallId, arguments: toolArgs }),
      metadata: {
        agent_name: agent.name,
        tool_type: agent.mcpServers && agent.mcpServers.length > 0 ? "mcp" : "custom",
      },
    });
    return scope.runAsync(async (span) => {
      logger.info("🔧 TOOL CALL: %s", toolName);
      // shortcut: JSON.stringify indent, not json.dumps(indent=2) (ensure_ascii); debug only.
      logger.debug("  Arguments: %s", logContent(JSON.stringify(toolArgs, null, 2)));
      if (agent.onToolCall) agent.onToolCall(agent, toolName, toolArgs as Dict);

      const tcObj: ToolCall = {
        id: toolCallId,
        type: "function",
        function: {
          name: toolName,
          arguments: typeof rawArgs === "string" ? rawArgs : pyJsonDumps(toolArgs),
        },
      };
      const policyStore = agent.policyStore ?? null;

      /** One executor attempt: the result message, or null when it returned nothing. */
      const attempt = async (executor: ToolServiceExecutor): Promise<Dict | null> => {
        const server = serverNameOf(executor.toolRegistry, toolName);
        if (server !== undefined) execMetadata.server_name = server;
        const results = await executor.executeToolCalls([tcObj], {
          traceId: context.traceId,
          policyStore,
          subject: policyStore ? agent.name : null,
          // Always passed: the approval request reads them even without a policy store.
          dataLabels: context.dataLabels,
          approval: approvalForCall(agent, context, toolCallId),
        });
        if (!results || results.length === 0) return null;
        const result = messageToDict(results[0]);
        // Tool provenance: a declared tool's result taints the run.
        if (agent.config) {
          const labels = resolveToolDataLabels(agent.config.toolDataLabels, toolName);
          if (labels.size > 0) context.taint(...labels);
        }
        const latencyMs = performance.now() - start;
        logger.info("✅ TOOL RESULT: %s -> %s", toolName, logContent(result.content ?? ""));
        span.setOutput(truncateData(result));
        span.addMetadata("latency_ms", pyRound(latencyMs, 2));
        span.addMetadata("success", true);
        metrics.recordLatency(`tool_${toolName}`, latencyMs, {
          agent_name: agent.name,
          success: true,
        });
        execMetadata.latency_ms = latencyMs;
        execMetadata.success = true;
        return result;
      };

      let agentExecutorFailed = false;
      if (agent.toolExecutor) {
        try {
          const result = await attempt(agent.toolExecutor);
          if (result !== null) return [result, execMetadata];
        } catch (e) {
          logger.warning("❌ TOOL ERROR: %s failed: %s", toolName, e);
          span.setError(pyStr(e));
          metrics.trackError(`tool_${toolName}`, asError(e), { agent_name: agent.name });
          execMetadata.error = pySlice(pyStr(e), 0, 100);
          agentExecutorFailed = true;
        }
      }

      if (this._toolExecutor) {
        const reason = agentExecutorFailed ? "agent executor failed" : "agent has no executor";
        logger.warning("⚠️ TOOL FALLBACK: %s retrying on global executor (%s)", toolName, reason);
        try {
          const result = await attempt(this._toolExecutor);
          if (result !== null) return [result, execMetadata];
        } catch (e) {
          span.setError(pyStr(e));
          span.addMetadata("success", false);
          logger.error("❌ TOOL ERROR: %s failed: %s", toolName, e);
          metrics.trackError(`tool_${toolName}`, asError(e), { agent_name: agent.name });
          execMetadata.latency_ms = performance.now() - start;
          execMetadata.error = pySlice(pyStr(e), 0, 100);
          throw new AgentToolError(`Tool execution failed: ${pyStr(e)}`, {
            toolName,
            toolArgs: toolArgs as Dict,
            agentName: agent.name,
            runId: context.runId,
            originalError: asError(e),
          });
        }
      }

      // No executor available (or neither returned a result).
      span.addMetadata("success", false);
      span.setError(`Tool '${toolName}' not available`);
      logger.warning("⚠️ NO EXECUTOR: Tool '%s' not available", toolName);
      execMetadata.latency_ms = performance.now() - start;
      execMetadata.error = `Tool '${toolName}' not available`;
      return [
        {
          role: "tool",
          tool_call_id: toolCallId,
          content: `Error: Tool '${toolName}' not available`,
        },
        execMetadata,
      ];
    });
  }

  /**
   * Execute several tool calls, in parallel when the runner config allows (bounded by
   * `maxParallelTools`). A failed tool yields an error message instead of failing the batch.
   * Results keep the input order; `toolSummary` collects each call's metadata.
   */
  async executeToolsBatch(
    agent: BaseAgent,
    toolCalls: ToolCallInput[],
    context: RunContext,
    toolSummary: ToolExecutionSummary | null = null,
  ): Promise<Dict[]> {
    if (toolCalls.length === 0) return [];

    // Provenance pre-taint: fold every call's DECLARED labels into the run before gating any of
    // them, so a sibling in the same (possibly parallel) batch is gated against them.
    const declared = agent.config?.toolDataLabels;
    if (declared && Object.keys(declared).length > 0) {
      warnOnUnresolvableDataLabels(agent);
      for (const tc of toolCalls) {
        const labels = resolveToolDataLabels(declared, nameOr(tc, ""));
        if (labels.size > 0) context.taint(...labels);
      }
    }

    const record = (m: ToolExecMetadata): void => {
      toolSummary?.addToolExecution(m.tool_name, m.latency_ms, m.server_name, m.success, m.error);
    };
    /** One call; an exception becomes an error message plus failure metadata. */
    const safeCall = async (
      tc: ToolCallInput,
      onError?: (e: unknown) => void,
    ): Promise<[Dict, ToolExecMetadata]> => {
      try {
        return await this.executeToolCall(agent, tc, context);
      } catch (e) {
        onError?.(e);
        const message = {
          role: "tool",
          tool_call_id: tcId(tc),
          content: `Tool execution error: ${pyStr(e)}`,
        };
        const failure: ToolExecMetadata = {
          tool_name: nameOr(tc, "unknown"),
          latency_ms: 0,
          server_name: null,
          success: false,
          error: pySlice(pyStr(e), 0, 100),
        };
        return [message, failure];
      }
    };

    if (toolCalls.length === 1 || !this._config?.parallelToolCalls) {
      const results: Dict[] = [];
      for (const tc of toolCalls) {
        const [result, meta] = await safeCall(tc);
        results.push(result);
        record(meta);
      }
      return results;
    }

    const maxParallel = this._config.maxParallelTools;
    logger.debug(
      "Executing %s tools in parallel (max %s concurrent)",
      toolCalls.length,
      maxParallel,
    );
    const withMeta = await gatherLimited(
      toolCalls.map(
        (tc) => () =>
          safeCall(tc, (e) =>
            logger.warning("Tool '%s' failed in parallel batch: %s", nameOr(tc, "unknown"), e),
          ),
      ),
      maxParallel,
    );
    return withMeta.map(([result, meta]) => {
      record(meta);
      return result;
    });
  }
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(pyStr(e));
}
