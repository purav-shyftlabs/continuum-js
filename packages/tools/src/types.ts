// Port of continuum/tools/types.py: artifacts, context variables/state, trust config/events, filters.
import {
  getSettings,
  maskValue,
  PyDateTime,
  pyLen,
  pySlice,
  pyStr,
} from "@shyftlabs/continuum-core";

/**
 * The MCP tool shape this package reads (`mcp.types.Tool`). Structural, because
 * `@modelcontextprotocol/sdk` is an optional peer; the SDK's `Tool` satisfies it.
 */
export interface MCPTool {
  name: string;
  description?: string | null;
  inputSchema: Record<string, unknown>;
  [key: string]: unknown;
}

// =============================================================================
// MCP Tool Artifacts (full response capture - cleared per run)
// =============================================================================

/** Constructor fields of {@link MCPToolArtifact} (Python dataclass fields, camelCase). */
export interface MCPToolArtifactInit {
  toolName: string;
  serverName: string;
  meta?: Record<string, unknown> | null;
  structuredContent?: Record<string, unknown> | null;
  textContent?: string | null;
  rawContent?: Record<string, unknown>[] | null;
  isError?: boolean;
  /** Defaults to now (UTC). A `PyDateTime` keeps a Python-written offset and microseconds. */
  timestamp?: Date | PyDateTime;
  latencyMs?: number;
}

/**
 * Full artifact from an MCP tool call: meta (widget templates), structured content (data for
 * rendering) and the text sent to the LLM. Per-run data, cleared at the start of each agent run.
 */
export class MCPToolArtifact {
  toolName: string;
  serverName: string;
  meta: Record<string, unknown> | null;
  structuredContent: Record<string, unknown> | null;
  textContent: string | null;
  rawContent: Record<string, unknown>[] | null;
  isError: boolean;
  timestamp: PyDateTime;
  latencyMs: number;

  constructor(init: MCPToolArtifactInit) {
    this.toolName = init.toolName;
    this.serverName = init.serverName;
    this.meta = init.meta ?? null;
    this.structuredContent = init.structuredContent ?? null;
    this.textContent = init.textContent ?? null;
    this.rawContent = init.rawContent ?? null;
    this.isError = init.isError ?? false;
    const ts = init.timestamp ?? new Date();
    this.timestamp = ts instanceof PyDateTime ? ts : PyDateTime.fromDate(ts);
    this.latencyMs = init.latencyMs ?? 0;
  }

  /** Python `to_dict()`: snake_case keys in this order; `timestamp` is `isoformat()`. */
  toDict(): Record<string, unknown> {
    return {
      tool_name: this.toolName,
      server_name: this.serverName,
      meta: this.meta,
      structured_content: this.structuredContent,
      text_content: this.textContent,
      raw_content: this.rawContent,
      is_error: this.isError,
      timestamp: this.timestamp.isoformat(),
      latency_ms: this.latencyMs,
    };
  }

  /** Python `from_dict()`: a missing or empty timestamp means now. */
  static fromDict(data: Record<string, unknown>): MCPToolArtifact {
    const ts = data.timestamp;
    return new MCPToolArtifact({
      toolName: data.tool_name as string,
      serverName: data.server_name as string,
      meta: data.meta as MCPToolArtifactInit["meta"],
      structuredContent: data.structured_content as MCPToolArtifactInit["structuredContent"],
      textContent: data.text_content as MCPToolArtifactInit["textContent"],
      rawContent: data.raw_content as MCPToolArtifactInit["rawContent"],
      isError: (data.is_error ?? false) as boolean,
      timestamp: ts ? PyDateTime.fromisoformat(ts as string) : new Date(),
      latencyMs: (data.latency_ms ?? 0) as number,
    });
  }

  /** Whether this artifact has widget information (`openai/*widget*` or `openai/*template*`). */
  hasWidget(): boolean {
    if (!this.meta) return false;
    return Object.keys(this.meta).some((key) => {
      const lower = key.toLowerCase();
      return key.startsWith("openai/") && (lower.includes("widget") || lower.includes("template"));
    });
  }

  /** The widget template URL if available (`meta["openai/outputTemplate"]`). */
  getWidgetTemplate(): unknown {
    if (!this.meta) return null;
    return this.meta["openai/outputTemplate"] ?? null;
  }
}

/** Collection of artifacts for a single agent run (run-scoped, cleared at run start). */
export class RunArtifacts {
  toolArtifacts: MCPToolArtifact[];
  runId: string | null;

  constructor(init: { toolArtifacts?: MCPToolArtifact[]; runId?: string | null } = {}) {
    this.toolArtifacts = init.toolArtifacts ?? [];
    this.runId = init.runId ?? null;
  }

  addArtifact(artifact: MCPToolArtifact): void {
    this.toolArtifacts.push(artifact);
  }

  /** Clear all artifacts (called at run start). */
  clear(): void {
    this.toolArtifacts.length = 0;
  }

  getByTool(toolName: string): MCPToolArtifact[] {
    return this.toolArtifacts.filter((a) => a.toolName === toolName);
  }

  getLatestByTool(toolName: string): MCPToolArtifact | null {
    return this.getByTool(toolName).at(-1) ?? null;
  }

  getWidgets(): MCPToolArtifact[] {
    return this.toolArtifacts.filter((a) => a.hasWidget());
  }

  /** Merged structured content of all artifacts; later artifacts win for the same key. */
  getStructuredData(): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    for (const a of this.toolArtifacts) {
      if (a.structuredContent) Object.assign(merged, a.structuredContent);
    }
    return merged;
  }

  toDict(): Record<string, unknown> {
    return { run_id: this.runId, tool_artifacts: this.toolArtifacts.map((a) => a.toDict()) };
  }

  static fromDict(data: Record<string, unknown>): RunArtifacts {
    const items = (data.tool_artifacts ?? []) as Record<string, unknown>[];
    return new RunArtifacts({
      runId: (data.run_id ?? null) as string | null,
      toolArtifacts: items.map((a) => MCPToolArtifact.fromDict(a)),
    });
  }

  isEmpty(): boolean {
    return this.toolArtifacts.length === 0;
  }
}

// =============================================================================
// Tool Context Variables (for session/state management across tool calls)
// =============================================================================

export type ContextScope = "session" | "run";

/** Constructor fields of {@link ToolContextVariable}. */
export interface ToolContextVariableInit {
  name: string;
  captureFrom?: string[] | null;
  injectInto?: string[] | null;
  jsonPath?: string | null;
  scope?: ContextScope;
  overrideLlmValue?: boolean;
  required?: boolean;
  sensitive?: boolean;
}

/** Configuration for a single context variable to capture from tool results and inject into calls. */
export class ToolContextVariable {
  /** Variable name to capture/inject (e.g. `session_id`). */
  name: string;
  /** Tools to capture from; `null` = any tool that returns it. */
  captureFrom: string[] | null;
  /** Tools to inject into; `null` = any tool with a matching parameter. */
  injectInto: string[] | null;
  /** Dot path to extract the value from the tool response; `null` = the variable name. */
  jsonPath: string | null;
  /** `session`: persisted in the session; `run`: cleared after the run. */
  scope: ContextScope;
  /** Override an LLM-provided value with the stored one. */
  overrideLlmValue: boolean;
  /** Declared but not enforced anywhere (as in Python). */
  required: boolean;
  /** Mask the value in serialized output. */
  sensitive: boolean;

  constructor(init: ToolContextVariableInit) {
    this.name = init.name;
    this.captureFrom = init.captureFrom ?? null;
    this.injectInto = init.injectInto ?? null;
    this.jsonPath = init.jsonPath ?? null;
    this.scope = init.scope ?? "session";
    this.overrideLlmValue = init.overrideLlmValue ?? true;
    this.required = init.required ?? false;
    this.sensitive = init.sensitive ?? false;
  }
}

const AUTO_CAPTURE_COMMON = new Set([
  "session_id",
  "sessionId",
  "session",
  "auth_token",
  "token",
  "access_token",
  "user_id",
  "userId",
]);

/** Constructor fields of {@link ToolContextConfig}. */
export interface ToolContextConfigInit {
  variables?: ToolContextVariable[];
  autoCaptureCommon?: boolean;
  namespace?: string | null;
  injectIntoSystemPrompt?: boolean;
}

/** Tool context variable capture and injection settings for one MCP server. */
export class ToolContextConfig {
  variables: ToolContextVariable[];
  /** Auto-capture (and inject) common variables: session ids, tokens, user ids. */
  autoCaptureCommon: boolean;
  /** Namespace for variable isolation; `null` = the server name. */
  namespace: string | null;
  /** Put captured variables into the system prompt. */
  injectIntoSystemPrompt: boolean;

  constructor(init: ToolContextConfigInit = {}) {
    this.variables = init.variables ?? [];
    this.autoCaptureCommon = init.autoCaptureCommon ?? true;
    this.namespace = init.namespace ?? null;
    this.injectIntoSystemPrompt = init.injectIntoSystemPrompt ?? true;
  }

  getVariableConfig(name: string): ToolContextVariable | null {
    return this.variables.find((v) => v.name === name) ?? null;
  }

  shouldCapture(toolName: string, varName: string): boolean {
    const cfg = this.getVariableConfig(varName);
    if (cfg) return cfg.captureFrom === null || cfg.captureFrom.includes(toolName);
    return this.autoCaptureCommon && AUTO_CAPTURE_COMMON.has(varName);
  }

  shouldInject(toolName: string, varName: string): boolean {
    const cfg = this.getVariableConfig(varName);
    if (cfg) return cfg.injectInto === null || cfg.injectInto.includes(toolName);
    // If we're auto-capturing, also auto-inject.
    return this.autoCaptureCommon;
  }

  getScope(varName: string): ContextScope {
    return this.getVariableConfig(varName)?.scope ?? "session";
  }
}

/** What to do about a tool catalogue that was never approved, or that changed. */
export type TrustAction = "block" | "warn" | "allow";

/** A change to a server's tool catalogue, as observed on one fetch. */
export class ToolChangeEvent {
  serverName: string;
  /** Tools that kept their name but altered their description or schema (the rug-pull signal). */
  changed: string[];
  added: string[];
  removed: string[];
  /** Tools with no entry in the approved catalogue. */
  unreviewed: string[];

  constructor(init: {
    serverName: string;
    changed?: string[];
    added?: string[];
    removed?: string[];
    unreviewed?: string[];
  }) {
    this.serverName = init.serverName;
    this.changed = init.changed ?? [];
    this.added = init.added ?? [];
    this.removed = init.removed ?? [];
    this.unreviewed = init.unreviewed ?? [];
  }

  /** Python `__bool__`: callers use this, never the object's truthiness. */
  hasChanges(): boolean {
    return (
      this.changed.length > 0 ||
      this.added.length > 0 ||
      this.removed.length > 0 ||
      this.unreviewed.length > 0
    );
  }
}

/** Constructor fields of {@link ToolTrustConfig}; an omitted action comes from settings. */
export interface ToolTrustConfigInit {
  pinPath?: string | null;
  onUnreviewed?: TrustAction;
  onDrift?: TrustAction;
  recordPath?: string | null;
  onChange?: ((event: ToolChangeEvent) => void) | null;
}

/** How much to trust an MCP server's tool catalogue (security finding F3). */
export class ToolTrustConfig {
  /** The *approved* catalogue, written only by `continuum mcp approve`; never by the runtime. */
  pinPath: string | null;
  /** Server or tool with no approved entry (settings `MCP_ON_UNREVIEWED`, default `block`). */
  onUnreviewed: TrustAction;
  /** Approved tool whose description or schema changed (settings `MCP_ON_DRIFT`, default `warn`). */
  onDrift: TrustAction;
  /** Where the runtime records what the server last served; defaults to a sibling of `pinPath`. */
  recordPath: string | null;
  /** In-process hook, called whenever a fetch observes a change. */
  onChange: ((event: ToolChangeEvent) => void) | null;
  /** True if `onUnreviewed` was passed explicitly rather than inherited from settings. */
  readonly requestedEnforcement: boolean;

  constructor(init: ToolTrustConfigInit = {}) {
    this.pinPath = init.pinPath ?? null;
    this.recordPath = init.recordPath ?? null;
    this.onChange = init.onChange ?? null;
    this.requestedEnforcement = init.onUnreviewed !== undefined;
    // Settings are read at construction, so tests can reset them between cases.
    this.onUnreviewed = init.onUnreviewed ?? (getSettings().mcpOnUnreviewed as TrustAction);
    this.onDrift = init.onDrift ?? (getSettings().mcpOnDrift as TrustAction);
  }

  /** `recordPath`, or the hidden sibling `.<stem>-last-seen<suffix>` of `pinPath`, or `null`. */
  get lastSeenPath(): string | null {
    if (this.recordPath !== null) return this.recordPath;
    if (this.pinPath === null) return null;
    // Pure string ops (edge-safe), as pathlib's with_name/stem/suffix.
    const path = this.pinPath.replace(/(.)\/+$/, "$1");
    const slash = path.lastIndexOf("/");
    const name = path.slice(slash + 1);
    const dot = name.lastIndexOf(".");
    const [stem, suffix] =
      dot > 0 && dot < name.length - 1 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    return `${path.slice(0, slash + 1)}.${stem}-last-seen${suffix}`;
  }
}

type Variables = Record<string, Record<string, unknown>>;
type Metadata = Record<string, Record<string, { scope: ContextScope; sensitive: boolean }>>;

/**
 * Runtime state for tool context variables, by namespace (MCP server name). Serialised with
 * `toDict`/`fromDict` into the Redis session shared with Python. Synchronous methods are atomic in
 * JS, so Python's lock has no counterpart.
 */
export class ToolContextState {
  private variables: Variables = {};
  private metadata: Metadata = {};

  get(namespace: string, name: string, defaultValue: unknown = null): unknown {
    const vars = this.variables[namespace];
    return vars && Object.hasOwn(vars, name) ? vars[name] : defaultValue;
  }

  /** Set a variable value with its metadata. */
  set(
    namespace: string,
    name: string,
    value: unknown,
    scope: ContextScope = "session",
    sensitive = false,
  ): void {
    // Null-prototype containers: a captured key such as "__proto__" stays a plain entry.
    this.variables[namespace] ??= Object.create(null);
    (this.variables[namespace] as Record<string, unknown>)[name] = value;
    this.metadata[namespace] ??= Object.create(null);
    (this.metadata[namespace] as Metadata[string])[name] = { scope, sensitive };
  }

  /** All variables of a namespace (a shallow copy). */
  getAll(namespace: string): Record<string, unknown> {
    return { ...this.variables[namespace] };
  }

  getAllNamespaces(): string[] {
    return Object.keys(this.variables);
  }

  has(namespace: string, name: string): boolean {
    const vars = this.variables[namespace];
    return vars !== undefined && Object.hasOwn(vars, name);
  }

  clearNamespace(namespace: string): void {
    delete this.variables[namespace];
    delete this.metadata[namespace];
  }

  /** Clear all run-scoped variables (keep session-scoped). */
  clearRunScoped(): void {
    for (const namespace of Object.keys(this.variables)) {
      const meta = this.metadata[namespace] ?? {};
      for (const [name, m] of Object.entries(meta)) {
        if (m.scope !== "run") continue;
        delete (this.variables[namespace] as Record<string, unknown>)[name];
        delete meta[name];
      }
    }
  }

  /** Merge variables from another state (other takes precedence). */
  mergeFrom(other: ToolContextState): void {
    for (const [ns, vars] of Object.entries(other.variables)) {
      this.variables[ns] = Object.assign(this.variables[ns] ?? Object.create(null), vars);
    }
    for (const [ns, meta] of Object.entries(other.metadata)) {
      this.metadata[ns] = Object.assign(this.metadata[ns] ?? Object.create(null), meta);
    }
  }

  private isSensitive(namespace: string, name: string): boolean {
    return this.metadata[namespace]?.[name]?.sensitive ?? false;
  }

  /**
   * Serialize for storage. Sensitive *string* values are replaced by `maskValue(value)`, so the
   * real secret is never persisted and a round trip yields the masked value.
   */
  toDict(): { variables: Variables; metadata: Metadata } {
    const masked: Variables = {};
    for (const [ns, vars] of Object.entries(this.variables)) {
      masked[ns] = Object.fromEntries(
        Object.entries(vars).map(([name, value]) => [
          name,
          this.isSensitive(ns, name) && typeof value === "string" ? maskValue(value) : value,
        ]),
      );
    }
    return { variables: masked, metadata: this.metadata };
  }

  /** Deserialize; the dicts are taken by reference, as in Python. */
  static fromDict(data: { variables?: Variables; metadata?: Metadata }): ToolContextState {
    const state = new ToolContextState();
    state.variables = data.variables ?? {};
    state.metadata = data.metadata ?? {};
    return state;
  }

  /**
   * Context text for the system prompt, or `null` when nothing is left to show. Sensitive
   * variables and `excludeNamespaces` (servers with `injectIntoSystemPrompt: false`) are left out.
   */
  toPromptContext(excludeNamespaces: Iterable<string> = []): string | null {
    if (Object.keys(this.variables).length === 0) return null;
    const exclude = new Set(excludeNamespaces);
    const lines = ["Current tool context (use these values for tool calls):"];
    for (const [namespace, vars] of Object.entries(this.variables)) {
      if (Object.keys(vars).length === 0 || exclude.has(namespace)) continue;
      const nsLines: string[] = [];
      for (const [name, value] of Object.entries(vars)) {
        if (this.isSensitive(namespace, name)) continue;
        let text = pyStr(value);
        if (pyLen(text) > 50) text = `${pySlice(text, 0, 47)}...`;
        nsLines.push(`    ${name}: ${text}`);
      }
      if (nsLines.length > 0) lines.push(`  [${namespace}]`, ...nsLines);
    }
    return lines.length > 1 ? lines.join("\n") : null;
  }

  isEmpty(): boolean {
    return Object.values(this.variables).every((vars) => Object.keys(vars).length === 0);
  }
}

// =============================================================================
// Tool filters
// =============================================================================

/** Context information available to tool filter functions. */
export interface ToolFilterContext {
  serverName: string;
  metadata?: Record<string, unknown> | null;
}

/** Whether a tool should be available; may be async. */
export type ToolFilterCallable = (
  context: ToolFilterContext,
  tool: MCPTool,
) => boolean | Promise<boolean>;

/** Static allowlist / blocklist of raw tool names. */
export interface ToolFilterStatic {
  allowedToolNames?: string[];
  blockedToolNames?: string[];
}

/** A function, a static configuration, or `null` (no filtering). */
export type ToolFilter = ToolFilterCallable | ToolFilterStatic | null;

/** A {@link ToolFilterStatic} from the given lists, or `null` when neither is given. */
export function createStaticToolFilter(
  options: { allowedToolNames?: string[] | null; blockedToolNames?: string[] | null } = {},
): ToolFilterStatic | null {
  const { allowedToolNames, blockedToolNames } = options;
  if (allowedToolNames == null && blockedToolNames == null) return null;
  const filter: ToolFilterStatic = {};
  if (allowedToolNames != null) filter.allowedToolNames = allowedToolNames;
  if (blockedToolNames != null) filter.blockedToolNames = blockedToolNames;
  return filter;
}
