// Module-level helpers of continuum/agent/execution/executor.py: catalogue placement, the handoff
// loop-guard key, gateway metadata, per-model usage attribution and tool-summary merging.
import {
  getLogger,
  isPlainObject,
  logOpts,
  PY_WHITESPACE_CLASS,
  pyCasefold,
  pyJsonLoads,
  pyStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { isOutputSchema, type LLMConfig } from "@shyftlabs/continuum-llm";
import type { BaseAgent } from "../base.js";
import type { RunContext } from "../types/run-context.js";
import { ToolExecutionSummary } from "../types/tool-summary.js";
import { TokenUsage } from "../types/usage.js";
import { pyIntOr0 } from "../utils/py-compat.js";
import { pyTruthy } from "./format.js";

const logger = getLogger("continuum.agent.execution.executor");

type Dict = Record<string, unknown>;

/**
 * Max consecutive handoffs of the SAME request to the SAME target before a handoff loop is
 * declared. Overridable per agent via `AgentConfig.maxConsecutiveHandoffs`.
 */
export const MAX_CONSECUTIVE_HANDOFFS = 3;

/** Must match HandoffExecutor's fallback reason — see {@link handoffArgs}. */
export const HANDOFF_DEFAULT_REASON = "Handoff requested";

/**
 * Extra LLM calls allowed to coax a valid structured output after the first attempt fails
 * validation. 1 = one retry.
 */
export const MAX_STRUCTURED_OUTPUT_RETRIES = 1;

/**
 * Where to insert the cache-marked tool catalogue: the index the builder recorded for the first
 * volatile block when it is an int in `[0, len]`, else the end of the leading run of system
 * messages. A malformed index falls back rather than throwing (hot path: a bad cache position is a
 * cost, an exception an outage).
 */
export function catalogueInsertIndex(
  messages: readonly unknown[],
  breakpointIndex: unknown,
): number {
  if (typeof breakpointIndex === "number" && Number.isInteger(breakpointIndex)) {
    if (breakpointIndex >= 0 && breakpointIndex <= messages.length) return breakpointIndex;
  }
  let insertAt = 0;
  for (const [i, msg] of messages.entries()) {
    if (isPlainObject(msg) && msg.role === "system") insertAt = i + 1;
    else break;
  }
  return insertAt;
}

/**
 * The `[reason, context]` a handoff tool call carries, mirroring HandoffExecutor's parsing
 * including its default reason (reading `null` instead would never match the chain entry and
 * silently disable the loop guard for argument-less handoffs).
 */
export function handoffArgs(toolCall: unknown): [unknown, unknown] {
  const fn = (toolCall as { function?: { arguments?: unknown } | null } | null)?.function;
  let raw: unknown = fn != null ? fn.arguments : undefined;
  if (typeof raw === "string") {
    try {
      raw = pyJsonLoads(raw);
    } catch {
      raw = {};
    }
  }
  const args: Dict = isPlainObject(raw) ? raw : {};
  return [pyTruthy(args.reason) ? args.reason : HANDOFF_DEFAULT_REASON, args.context ?? null];
}

const WS_RUN = new RegExp(`[${PY_WHITESPACE_CLASS}]+`);

/**
 * Comparison key for a handoff request: case- and whitespace-insensitive. Excludes `history`, which
 * grows every turn and would make every handoff unique.
 */
export function handoffPayloadKey(reason: unknown, context: unknown): string {
  const part = (v: unknown): string => (pyTruthy(v) ? pyStr(v) : "");
  const raw = `${part(reason)}\x00${part(context)}`;
  return pyCasefold(raw)
    .split(WS_RUN)
    .filter((p) => p.length > 0)
    .join(" ");
}

/** Inject gateway metadata into `extra_body.metadata` when the Smart Gateway is configured. */
export function enrichConfigForGateway(config: LLMConfig, context: RunContext): LLMConfig {
  if (!settings.smartGatewayUrl) return config;
  return config.withOverrides({
    extraBody: {
      metadata: {
        session_id: context.sessionId || context.runId,
        trace_id: context.traceId,
      },
    },
  });
}

/** The LLM response fields the executor reads (an `LLMResponse`, or a test double). */
export interface ExecutorLLMResponse {
  content?: string | null;
  tool_calls?: unknown[] | null;
  usage?: {
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
    total_tokens?: number | null;
  } | null;
  model?: string | null;
}

/**
 * A single-call `TokenUsage` attributed to the RESOLVED model (`response.model`), falling back to
 * the configured model; when neither is known the per-model entry is skipped.
 */
export function usageWithModel(
  response: ExecutorLLMResponse,
  fallbackModel: string | null,
): TokenUsage {
  const u = response.usage ?? {};
  const prompt = pyIntOr0(u.prompt_tokens);
  const completion = pyIntOr0(u.completion_tokens);
  const total = pyIntOr0(u.total_tokens);
  const model = response.model || fallbackModel;
  return new TokenUsage({
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total,
    modelUsage: model
      ? { [model]: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } }
      : {},
  });
}

/** Merge per-turn tool summaries into one (`null` for an empty list). */
export function mergeToolSummaries(
  summaries: readonly ToolExecutionSummary[],
): ToolExecutionSummary | null {
  if (summaries.length === 0) return null;
  const merged = new ToolExecutionSummary();
  for (const s of summaries) {
    merged.toolsUsed.push(...s.toolsUsed);
    merged.toolCount += s.toolCount;
    merged.totalLatencyMs += s.totalLatencyMs;
    Object.assign(merged.toolLatencies, s.toolLatencies);
    merged.successCount += s.successCount;
    merged.errorCount += s.errorCount;
    merged.errors.push(...s.errors);
    merged.inputTokens += s.inputTokens;
    merged.outputTokens += s.outputTokens;
    for (const server of s.serversUsed) {
      if (!merged.serversUsed.includes(server)) merged.serversUsed.push(server);
    }
    Object.assign(merged.authInfo, s.authInfo);
  }
  return merged;
}

/** Python `content.split("NEED_TOOL:")[1].strip().split()[0].rstrip(".,;")`. */
export function neededToolName(content: string): string {
  const first = pyStrip(content.split("NEED_TOOL:")[1] as string)
    .split(WS_RUN)
    .filter((p) => p.length > 0)[0];
  // PARITY(py-2.1.0): an empty remainder raises IndexError, failing the turn.
  if (first === undefined) throw new IndexError("list index out of range");
  return first.replace(/[.,;]+$/, "");
}

/** The INFO line for an agent in (deprecated) JSON mode. */
export function logJsonMode(agent: BaseAgent): void {
  const js = agent.jsonSchema;
  let info = "enabled";
  if (pyTruthy(js)) {
    info += isOutputSchema(js) ? ` with schema: ${js.name}` : " with JSON schema dict";
  } else {
    info += " (simple json_object mode)";
  }
  logger.info(
    "📋 JSON mode %s for agent %s",
    info,
    agent.name,
    logOpts({
      extra: {
        agent_name: agent.name,
        json_mode: true,
        json_schema: isOutputSchema(js) ? js.name : isPlainObject(js) ? "dict" : null,
      },
    }),
  );
}

/** An `IndexError` (Python's name), for the list-index failures kept for parity. */
export class IndexError extends Error {
  static {
    IndexError.prototype.name = "IndexError";
  }
}
