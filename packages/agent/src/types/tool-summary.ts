// ToolExecutionSummary of continuum/agent/types.py: persisted in session message metadata
// (`tool_execution_summary`) and read by Python and JS.
import { pyLen, pyRound, pySlice } from "@shyftlabs/continuum-core";
import { orDefault, pyGet } from "../utils/py-compat.js";

/** Constructor fields of {@link ToolExecutionSummary}. */
export interface ToolExecutionSummaryInit {
  toolsUsed?: string[];
  toolCount?: number;
  totalLatencyMs?: number;
  toolLatencies?: Record<string, number>;
  serversUsed?: string[];
  successCount?: number;
  errorCount?: number;
  errors?: string[];
  authInfo?: Record<string, string>;
  inputTokens?: number;
  outputTokens?: number;
}

/** Options of {@link ToolExecutionSummary.setAuthInfo}; extra keys are copied verbatim. */
export interface AuthInfoOptions {
  jwtExpiry?: string | null;
  apiKeyId?: string | null;
  tokenType?: string | null;
  [key: string]: string | null | undefined;
}

/**
 * Lightweight summary of tool executions during a turn, stored as metadata on the final assistant
 * message instead of full tool calls and results (no cross-model tool_call_id issues, fewer
 * tokens in session history; detailed traces stay in Langfuse).
 */
export class ToolExecutionSummary {
  toolsUsed: string[];
  toolCount: number;
  totalLatencyMs: number;
  /** tool name -> latency in ms (last execution wins). */
  toolLatencies: Record<string, number>;
  serversUsed: string[];
  successCount: number;
  errorCount: number;
  /** Brief error messages. */
  errors: string[];
  /** Auth/internal details, masked for security. */
  authInfo: Record<string, string>;
  inputTokens: number;
  outputTokens: number;

  constructor(init: ToolExecutionSummaryInit = {}) {
    this.toolsUsed = orDefault(init.toolsUsed, []);
    this.toolCount = orDefault(init.toolCount, 0);
    this.totalLatencyMs = orDefault(init.totalLatencyMs, 0);
    this.toolLatencies = orDefault(init.toolLatencies, {});
    this.serversUsed = orDefault(init.serversUsed, []);
    this.successCount = orDefault(init.successCount, 0);
    this.errorCount = orDefault(init.errorCount, 0);
    this.errors = orDefault(init.errors, []);
    this.authInfo = orDefault(init.authInfo, {});
    this.inputTokens = orDefault(init.inputTokens, 0);
    this.outputTokens = orDefault(init.outputTokens, 0);
  }

  /** Add a tool execution to the summary. */
  addToolExecution(
    toolName: string,
    latencyMs: number,
    serverName: string | null = null,
    success = true,
    error: string | null = null,
  ): void {
    this.toolsUsed.push(toolName);
    this.toolCount += 1;
    this.totalLatencyMs += latencyMs;
    this.toolLatencies[toolName] = latencyMs;
    if (serverName && !this.serversUsed.includes(serverName)) this.serversUsed.push(serverName);
    if (success) {
      this.successCount += 1;
    } else {
      this.errorCount += 1;
      // Keep error messages brief.
      if (error) this.errors.push(`${toolName}: ${pySlice(error, 0, 100)}`);
    }
  }

  /** Set masked auth information: an API key id shows only its last 4 characters. */
  setAuthInfo(options: AuthInfoOptions = {}): void {
    const { jwtExpiry, apiKeyId, tokenType, ...extra } = options;
    if (jwtExpiry) this.authInfo.jwt_exp = jwtExpiry;
    if (apiKeyId) {
      this.authInfo.api_key_id = pyLen(apiKeyId) > 4 ? `...${pySlice(apiKeyId, -4)}` : "****";
    }
    if (tokenType) this.authInfo.token_type = tokenType;
    for (const [key, value] of Object.entries(extra)) this.authInfo[key] = value as string;
  }

  /** Convert to dictionary for storage (latencies rounded with Python `round(v, 2)`). */
  toDict(): Record<string, unknown> {
    return {
      tools_used: this.toolsUsed,
      tool_count: this.toolCount,
      total_latency_ms: pyRound(this.totalLatencyMs, 2),
      tool_latencies: Object.fromEntries(
        Object.entries(this.toolLatencies).map(([k, v]) => [k, pyRound(v, 2)]),
      ),
      servers_used: this.serversUsed,
      success_count: this.successCount,
      error_count: this.errorCount,
      errors: this.errors,
      auth_info: this.authInfo,
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
    };
  }

  /** Create from dictionary. */
  static fromDict(data: Record<string, unknown>): ToolExecutionSummary {
    return new ToolExecutionSummary({
      toolsUsed: pyGet(data, "tools_used", []),
      toolCount: pyGet(data, "tool_count", 0),
      totalLatencyMs: pyGet(data, "total_latency_ms", 0),
      toolLatencies: pyGet(data, "tool_latencies", {}),
      serversUsed: pyGet(data, "servers_used", []),
      successCount: pyGet(data, "success_count", 0),
      errorCount: pyGet(data, "error_count", 0),
      errors: pyGet(data, "errors", []),
      authInfo: pyGet(data, "auth_info", {}),
      inputTokens: pyGet(data, "input_tokens", 0),
      outputTokens: pyGet(data, "output_tokens", 0),
    });
  }

  /** Check if no tools were executed. */
  isEmpty(): boolean {
    return this.toolCount === 0;
  }
}
