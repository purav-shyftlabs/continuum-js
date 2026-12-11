// Port of continuum/tools/executor.py: ToolExecutor (rate limit, concurrency, policy/approval gates).
import {
  compareCodePoints,
  getLogger,
  logOpts,
  type PolicyStore,
  pyFloatRepr,
  pyJsonDumps,
  pyJsonLoads,
  pyStr,
} from "@shyftlabs/continuum-core";
import type { ChatMessage, ToolCall, ToolDefinition } from "@shyftlabs/continuum-llm";
import { traceTool } from "@shyftlabs/continuum-observability";
import { MCPError, MCPServerUnreviewedError, MCPToolError } from "./exceptions.js";
import type { MCPServer } from "./mcp/base.js";
import { MCPUtil } from "./mcp-util.js";
import { buildNamespacedToolName } from "./naming.js";
import {
  requestApproval,
  ToolAccessDeniedError,
  ToolApprovalDecision,
  ToolApprovalDeniedError,
  ToolApprovalRequest,
  type ToolApprovalSettings,
} from "./tool-executor-approval.js";
import {
  captureContextVariables,
  contextNamespace,
  injectContextVariables,
  resolveJsonPath,
  validateInjectionType,
  warnOnUnmatchedContextToolNames,
} from "./tool-executor-context.js";
import {
  combinedUnreviewedError,
  RateLimiter,
  refusalContent,
  Semaphore,
  ToolExecutorConfig,
  toolMessage,
} from "./tool-executor-support.js";
import { type MCPTool, MCPToolArtifact, RunArtifacts, ToolContextState } from "./types.js";

export * from "./tool-executor-approval.js";
export {
  COMMON_CONTEXT_VARIABLES,
  RateLimiter,
  SENSITIVE_CONTEXT_VARIABLES,
  Semaphore,
  ToolExecutorConfig,
  type ToolExecutorConfigInit,
} from "./tool-executor-support.js";

const logger = getLogger("continuum.tools.executor");

/** Servers mapped to the RAW tool names they may contribute (`null`: every tool). */
export type ToolRegistryConfig = Map<MCPServer, readonly string[] | null>;
/** Registry key (the LLM-facing name) -> the server and tool it dispatches to. */
export type ToolRegistry = Map<string, [MCPServer, MCPTool]>;

/** Constructor options of {@link ToolExecutor}. */
export interface ToolExecutorOptions {
  /** Servers and their allowed tools; built into the registry by `initialize()`. */
  toolRegistry?: ToolRegistryConfig | null;
  /** Rate limiting and concurrency control. */
  config?: ToolExecutorConfig | null;
  /** Shared state for variable capture/injection; a new empty state by default. */
  contextState?: ToolContextState | null;
  /**
   * Prefix registry keys with the server name, `<server>__<tool>` (default true). Must match the
   * `namespaceTools` used with {@link MCPUtil.getAllFunctionTools}. PolicyStore resources and
   * tool-attention `always_promote` match the namespaced key; `tool_filter` and `allowed_tools`
   * match the RAW tool name.
   */
  namespaceTools?: boolean;
}

/** Per-call options of {@link ToolExecutor.executeToolCall}. */
export interface ExecuteOptions {
  traceId?: string | null;
  spanId?: string | null;
  metadata?: Record<string, unknown> | null;
  /** When given with `subject`, a `tool:<name>` resource check runs before execution. */
  policyStore?: Pick<PolicyStore, "check"> | null;
  /** Caller identity for policy evaluation (typically the agent name). */
  subject?: string | null;
  /** Active run data labels, passed as additional policy subjects. */
  dataLabels?: ReadonlySet<string> | null;
  /** Human approval gate (security finding F7). */
  approval?: ToolApprovalSettings | null;
}

const TIMED_OUT = Symbol("timeout");
const JSON_ERROR_RE = /json|Expecting value|Unterminated string|Expecting property name/i;

/**
 * Executes tool calls from LLM responses: maps tool names to MCP servers, executes them and returns
 * the results as `role: "tool"` ChatMessages. Captures and injects context variables (e.g. a
 * session id from `create_session` into later cart calls).
 */
export class ToolExecutor {
  toolRegistry: ToolRegistry = new Map();
  /** Executes several calls concurrently; one failing call does not cancel the others. */
  readonly executeToolCalls: (
    toolCalls: ToolCall[],
    options?: ExecuteOptions,
  ) => Promise<ChatMessage[]>;
  protected toolRegistryConfig: ToolRegistryConfig | null;
  protected config: ToolExecutorConfig;
  protected namespaceTools: boolean;
  protected initialized = false;
  protected _contextState: ToolContextState;
  protected _runArtifacts: RunArtifacts = new RunArtifacts();
  protected semaphore: Semaphore;
  protected rateLimiter: RateLimiter;

  constructor(options: ToolExecutorOptions = {}) {
    this.toolRegistryConfig = options.toolRegistry ?? null;
    this.config = options.config || new ToolExecutorConfig();
    this.namespaceTools = options.namespaceTools ?? true;
    this._contextState = options.contextState || new ToolContextState();
    this.semaphore = new Semaphore(this.config.maxConcurrentCalls);
    this.rateLimiter = new RateLimiter(this.config.rateLimitPerSecond);
    this.executeToolCalls = traceTool({
      name: "execute_tool_calls",
      toolType: "mcp",
      captureOutput: true,
      // Python's parameter names; the keyword ones are read from the options object.
      argNames: ["tool_calls"],
      kwNames: [
        ...["trace_id", "span_id", "metadata", "policy_store", "subject", "data_labels"],
        "approval",
      ],
    })(this.runToolCalls.bind(this)) as typeof this.executeToolCalls;
  }

  /** The context state, for external access. */
  get contextState(): ToolContextState {
    return this._contextState;
  }

  set contextState(state: ToolContextState) {
    this._contextState = state;
  }

  /** Run artifacts (cleared per run). */
  get runArtifacts(): RunArtifacts {
    return this._runArtifacts;
  }

  /** Clear all run artifacts; call at the start of each run. */
  clearRunArtifacts(runId: string | null = null): void {
    this._runArtifacts.clear();
    this._runArtifacts.runId = runId;
  }

  /** Walk a dot-notation path through nested objects; null when any step is missing. */
  static resolveJsonPath: typeof resolveJsonPath = resolveJsonPath;
  /** Does `value` match the JSON schema type (Python isinstance: a boolean is an integer)? */
  static validateInjectionType: typeof validateInjectionType = validateInjectionType;

  /**
   * Namespaces whose captured variables must not be shown to the model: any server storing under
   * it set `ToolContextConfig.injectIntoSystemPrompt = false`. Read from the configured registry, so
   * it needs no connection and follows the current configs.
   */
  namespacesKeptOutOfPrompt(): Set<string> {
    const servers = [...(this.toolRegistryConfig?.keys() ?? [])];
    for (const [server] of this.toolRegistry.values()) servers.push(server);
    const out = new Set<string>();
    for (const s of servers) {
      if (s.contextConfig && !s.contextConfig.injectIntoSystemPrompt) out.add(this.getNamespace(s));
    }
    return out;
  }

  /** The namespace of a server's context variables. */
  protected getNamespace(server: MCPServer): string {
    return contextNamespace(server);
  }

  /** Inject stored context variables into the arguments (mutated and returned). */
  injectContextVariables(
    server: MCPServer,
    tool: MCPTool,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    return injectContextVariables(this._contextState, server, tool, args);
  }

  /** Capture context variables from a tool result (`toolName` is the server's RAW name). */
  captureContextVariables(server: MCPServer, toolName: string, result: string): void {
    captureContextVariables(this._contextState, server, toolName, result);
  }

  /**
   * Build the registry from the configured servers. `metadata` is executor-lifetime filtering
   * context (a tenant, an environment) forwarded to `server.listTools()`, not per-caller context.
   */
  async initialize(metadata: Record<string, unknown> | null = null): Promise<void> {
    if (this.toolRegistryConfig && this.toolRegistryConfig.size > 0) {
      await this.buildRegistry(this.toolRegistryConfig, null, metadata);
    }
    this.initialized = true;
  }

  /**
   * LLM-facing tool definitions from the built registry (no second `listTools()` round trip); the
   * registry key is each definition's name.
   */
  getToolDefinitions(normalizeSchemas = true, strictMode = false): ToolDefinition[] {
    if (!this.initialized && this.toolRegistryConfig && this.toolRegistryConfig.size > 0) {
      throw Object.assign(
        new Error(
          "get_tool_definitions() called before initialize(). Call await executor.initialize() first.",
        ),
        { name: "RuntimeError" },
      );
    }
    return [...this.toolRegistry].map(([key, [server, tool]]) => {
      const def = MCPUtil.toFunctionTool(tool, server, normalizeSchemas, strictMode);
      def.function.name = key;
      return def;
    });
  }

  /**
   * Build the registry key -> (server, tool) mapping into `target` (default: the live registry).
   * A duplicate key raises MCPError. Every unreviewed server is collected and refused at once.
   */
  async buildRegistry(
    toolRegistry: ToolRegistryConfig,
    target: ToolRegistry | null = null,
    metadata: Record<string, unknown> | null = null,
  ): Promise<void> {
    const dest = target ?? this.toolRegistry;
    // Collected, not raised on sight: refusing at the first hides the rest (one deploy per server).
    const unreviewed: MCPServerUnreviewedError[] = [];
    for (const [server, allowed] of toolRegistry) {
      try {
        const mcpTools = await server.listTools(metadata);
        warnOnUnmatchedContextToolNames(server, mcpTools);
        MCPUtil.warnIfServerNameIsDerived(server, this.namespaceTools);
        for (const tool of mcpTools) {
          if (allowed !== null && !allowed.includes(tool.name)) continue; // RAW name
          const key = this.namespaceTools
            ? buildNamespacedToolName(server.name, tool.name)
            : tool.name;
          const existing = dest.get(key);
          if (existing !== undefined) {
            throw new MCPError(
              `Duplicate tool name '${key}': provided by both '${existing[0].name}' and '${server.name}'. Exclude one via the per-server allowed_tools list or a tool_filter, or give the servers distinct names.`,
              { serverName: server.name },
            );
          }
          dest.set(key, [server, tool]);
        }
      } catch (e) {
        if (e instanceof MCPServerUnreviewedError) unreviewed.push(e);
        else if (e instanceof MCPError) throw e;
        else {
          logger.error("Error building tool registry for server %s: %s", server.name, e);
          throw e;
        }
      }
    }
    // One server: the original error untouched, so runbooks quoting it stay valid.
    if (unreviewed.length === 1) throw unreviewed[0];
    if (unreviewed.length > 1) throw combinedUnreviewedError(unreviewed);
  }

  /** Run the F7 approval gate; throws ToolApprovalDeniedError unless explicitly approved. */
  private async approve(
    toolName: string,
    args: Record<string, unknown>,
    approval: ToolApprovalSettings,
    options: ExecuteOptions,
  ): Promise<void> {
    // Fail closed: declared for approval with nobody to ask refuses.
    const decision =
      approval.handler === null
        ? new ToolApprovalDecision({
            approved: false,
            reason: "No approval handler is configured for this agent.",
          })
        : await requestApproval(
            new ToolApprovalRequest({
              toolName,
              arguments: args,
              agentName: approval.agentName,
              runId: (options.metadata?.run_id as string | undefined) ?? null,
              dataLabels: new Set(options.dataLabels ?? []),
            }),
            approval.handler,
            approval.timeout,
          );
    if (!decision.approved) {
      throw new ToolApprovalDeniedError({
        toolName,
        reviewer: decision.reviewer,
        reason: decision.reason,
        deferred: decision.deferred,
      });
    }
    logger.info(
      "Tool '%s' approved%s",
      toolName,
      decision.reviewer ? ` by ${decision.reviewer}` : "",
    );
  }

  /**
   * Execute one tool call and return its `role: "tool"` message. Order: registry lookup, policy
   * check, argument parse, approval gate (outside the tool timeout), injection, rate limit,
   * semaphore, invocation with timeout, capture.
   *
   * @throws MCPToolError if the tool is not in the registry.
   * @throws ToolAccessDeniedError if a policy denies the call.
   * @throws ToolApprovalDeniedError if the approval gate does not approve it.
   */
  async executeToolCall(toolCall: ToolCall, options: ExecuteOptions = {}): Promise<ChatMessage> {
    const toolName = toolCall.function.name;
    const entry = this.toolRegistry.get(toolName);
    if (entry === undefined) {
      const msg = `Tool '${toolName}' not found in registry`;
      logger.error(msg);
      throw new MCPToolError(msg, { toolName });
    }
    const [server, tool] = entry;

    // Deny-overrides policy; data labels are extra subjects so a tainted run can be denied tools.
    const { policyStore, subject, dataLabels } = options;
    if (policyStore != null && subject != null) {
      const subjects =
        dataLabels && dataLabels.size > 0
          ? [subject, ...[...dataLabels].sort(compareCodePoints)]
          : subject;
      const decision = policyStore.check(subjects, `tool:${toolName}`);
      if (!decision.allowed) {
        throw new ToolAccessDeniedError({
          toolName,
          policyName: decision.policyName,
          subject,
          denialMessage: decision.denialMessage,
        });
      }
    }

    let args: Record<string, unknown>;
    try {
      args = toolCall.function.arguments
        ? (pyJsonLoads(toolCall.function.arguments) as Record<string, unknown>)
        : {};
    } catch {
      args = {};
    }

    // After policy (no point asking a person about a call policy refuses), before injection, and
    // outside the timeout: a reviewer thinking is not a hung server.
    if (options.approval?.covers(toolName))
      await this.approve(toolName, args, options.approval, options);

    args = this.injectContextVariables(server, tool, args);
    const argumentsStr = pyJsonDumps(args);

    await this.rateLimiter.acquire();
    return this.semaphore.run(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // shortcut: a timed-out call keeps running (MCPServer.callTool takes no AbortSignal); pass one when the server API grows it.
        const outcome = await Promise.race([
          MCPUtil.invokeMcpToolWithArtifact(server, tool, argumentsStr, {
            traceId: options.traceId ?? null,
            spanId: options.spanId ?? null,
            metadata: options.metadata ?? null,
          }),
          new Promise<typeof TIMED_OUT>((r) => {
            timer = setTimeout(() => r(TIMED_OUT), this.config.timeoutSeconds * 1000);
          }),
        ]);
        if (outcome === TIMED_OUT) return this.timedOut(toolName, server, toolCall.id);
        const [result, artifact] = outcome;
        this._runArtifacts.addArtifact(artifact);
        this.onToolResult(toolName, result, artifact);
        // Capture by the RAW tool name: the context config is scoped to this one server.
        try {
          this.captureContextVariables(server, tool.name, result);
        } catch (e) {
          logger.debug(
            "Context variable capture failed for tool '%s': %s",
            toolName,
            e,
            logOpts({ extra: { tool_name: toolName, server_name: server.name } }),
          );
        }
        const content = artifact.isError
          ? pyJsonDumps({ error: result, error_type: "MCPToolError", is_error: true })
          : result;
        return toolMessage(content, toolCall.id);
      } catch (e) {
        return this.failed(toolName, server, toolCall.id, e);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  private timedOut(toolName: string, server: MCPServer, toolCallId: string): ChatMessage {
    const errorResult = pyJsonDumps({
      error: `Tool '${toolName}' timed out after ${pyFloatRepr(this.config.timeoutSeconds)}s`,
      error_type: "TimeoutError",
    });
    logger.error("Tool execution timed out: %s", toolName);
    this._runArtifacts.addArtifact(
      new MCPToolArtifact({
        toolName,
        serverName: server.name,
        textContent: errorResult,
        isError: true,
        latencyMs: this.config.timeoutSeconds * 1000,
      }),
    );
    return toolMessage(errorResult, toolCallId);
  }

  private failed(toolName: string, server: MCPServer, toolCallId: string, e: unknown): ChatMessage {
    const errorMsg = pyStr(e);
    const errorType = e instanceof Error ? e.name : typeof e;
    const isJsonError = JSON_ERROR_RE.test(errorMsg) || errorType.includes("JSONDecodeError");
    logger.error(
      isJsonError
        ? "❌ Tool execution failed due to invalid JSON response for '%s': %s"
        : "Tool execution failed for '%s': %s",
      toolName,
      errorMsg,
      logOpts({
        extra: {
          tool_name: toolName,
          server_name: server.name,
          error_type: errorType,
          ...(isJsonError ? { is_json_error: true } : {}),
        },
      }),
    );
    const errorResult = pyJsonDumps({ error: errorMsg, error_type: errorType });
    this._runArtifacts.addArtifact(
      new MCPToolArtifact({
        toolName,
        serverName: server.name,
        textContent: errorResult,
        isError: true,
      }),
    );
    return toolMessage(errorResult, toolCallId);
  }

  private async runToolCalls(
    toolCalls: ToolCall[],
    options: ExecuteOptions = {},
  ): Promise<ChatMessage[]> {
    const settled = await Promise.allSettled(
      toolCalls.map((tc) => this.executeToolCall(tc, options)),
    );
    return this.processToolResults(
      settled.map((s) =>
        s.status === "fulfilled"
          ? s.value
          : s.reason instanceof Error
            ? s.reason
            : new Error(pyStr(s.reason)),
      ),
      toolCalls,
    );
  }

  /**
   * Turn exceptions into tool results the model can act on. A governance refusal (policy or
   * approval) is a designed outcome: logged at INFO and handed back as content.
   */
  processToolResults(
    results: readonly (ChatMessage | Error)[],
    toolCalls: readonly ToolCall[],
  ): ChatMessage[] {
    return results.map((result, i) => {
      if (!(result instanceof Error)) return result;
      const tc = toolCalls[i] as ToolCall;
      return toolMessage(refusalContent(result, tc.function.name), tc.id);
    });
  }

  /** Called after every successful tool execution; override for custom logging. */
  onToolResult(_toolName: string, _result: string, _artifact: MCPToolArtifact): void {}

  /** The registry keys (LLM-facing tool names). */
  getAvailableTools(): string[] {
    return [...this.toolRegistry.keys()];
  }

  /** Rebuild into a temporary map and swap it in only once complete (calls keep the old one). */
  async refreshRegistry(
    toolRegistry: ToolRegistryConfig,
    metadata: Record<string, unknown> | null = null,
  ): Promise<void> {
    const temp: ToolRegistry = new Map();
    await this.buildRegistry(toolRegistry, temp, metadata);
    this.toolRegistry = temp;
  }
}
