// Port of continuum/tools/mcp.py L266-1280: _MCPServerWithClientSession, the base of the stdio,
// SSE and streamable-HTTP servers. The F3 tripwire and gate live in catalogue-trust.ts.
import {
  getLogger,
  isPlainObject,
  logOpts,
  pyStr,
  ValidationError,
} from "@shyftlabs/continuum-core";
import { MCPConnectionError, MCPError, MCPServerUnreviewedError } from "../exceptions.js";
import { cleanTool } from "../hardening.js";
import {
  type MCPTool,
  type ToolContextConfig,
  type ToolFilter,
  type ToolFilterStatic,
  ToolTrustConfig,
} from "../types.js";
import { VERSION } from "../version.js";
import {
  type CallToolResult,
  type GetPromptResult,
  type ListPromptsResult,
  MCPServer,
  type Resource,
} from "./base.js";
import { CatalogueTrust } from "./catalogue-trust.js";
import { ExactSchemaTap } from "./exact-schemas.js";

const logger = getLogger("continuum.tools.mcp");

/** Per-request options passed to the SDK (`RequestOptions`). */
export interface MCPRequestOptions {
  timeout?: number;
}

/**
 * The client-session calls a session server makes: the subset of the SDK `Client` it uses (the
 * SDK client satisfies it). Tests assign an in-memory fake to `server.session`, as Python did.
 */
export interface MCPClientSession {
  listTools(params?: unknown, options?: MCPRequestOptions): Promise<{ tools: MCPTool[] }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: MCPRequestOptions,
  ): Promise<CallToolResult>;
  listPrompts(params?: unknown, options?: MCPRequestOptions): Promise<ListPromptsResult>;
  getPrompt(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: MCPRequestOptions,
  ): Promise<GetPromptResult>;
  listResources(params?: unknown, options?: MCPRequestOptions): Promise<{ resources: Resource[] }>;
  readResource(
    params: { uri: string },
    options?: MCPRequestOptions,
  ): Promise<{ contents: Record<string, unknown>[] }>;
}

/** A server notification as the SDK delivers it (`{method, params}`). */
export interface MCPSessionMessage {
  method: string;
  params?: unknown;
}

/** Caller hook for session notifications (Python `message_handler`). */
export type MCPMessageHandler = (message: MCPSessionMessage) => void | Promise<void>;

/** The SDK transport, structurally (`start`/`send`/`close`). */
export interface MCPTransport {
  start(): Promise<void>;
  close(): Promise<void>;
  [key: string]: unknown;
}

/** What `initialize` returned, rebuilt from the SDK client's getters. */
export interface ServerInitializeResult {
  serverInfo: unknown;
  capabilities: unknown;
  instructions: string | undefined;
}

/** Options shared by the session-based servers; defaults as in Python. */
export interface MCPServerWithClientSessionOptions {
  /** Cache the tools list after the first fetch; invalidated on connect and on `list_changed`. */
  cacheToolsList?: boolean;
  /** Per-request timeout in seconds (default 5); `null`/`0` leaves the SDK default. */
  clientSessionTimeoutSeconds?: number | null;
  toolFilter?: ToolFilter;
  useStructuredContent?: boolean;
  /** Retries of failed transient `listTools`/`callTool` calls; `-1` retries forever. Default 0. */
  maxRetryAttempts?: number;
  /** Base delay in seconds of the exponential backoff, `base * 2 ** (attempt - 1)`. Default 1. */
  retryBackoffSecondsBase?: number;
  /** Called for session notifications after our own `tools/list_changed` handling. */
  messageHandler?: MCPMessageHandler | null;
  contextConfig?: ToolContextConfig | null;
  /** Call `listTools()` once after connect to fail fast. Default false. */
  validateOnConnect?: boolean;
  /** Tool-catalogue trust settings (security finding F3); defaults to memory-only. */
  trustConfig?: ToolTrustConfig | null;
}

const DRAIN_TIMEOUT_MS = 30_000;
const NOT_CONNECTED = "Server not initialized. Make sure you call `connect()` first.";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Python retried `ConnectionError`, `TimeoutError`, `OSError` and `MCPConnectionError`. In JS: Node
 * system errors (string `code`), `fetch failed`, timeouts (`TimeoutError`, SDK code -32001).
 */
function isTransient(e: unknown): boolean {
  if (e instanceof MCPConnectionError) return true;
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  if (e.name === "TimeoutError" || typeof code === "string" || code === -32001) return true;
  return e instanceof TypeError && e.message === "fetch failed";
}

/** Python's JSONDecodeError detection, by type and then by name/message. */
function isJsonError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e instanceof SyntaxError) return true;
  return e.name.includes("JSONDecodeError") || e.name.includes("JsonDecodeError");
}

type ParseResult = { success: boolean; data?: unknown; error?: unknown };
type SafeParser = { safeParse(data: unknown): ParseResult };
type Requester = { request(req: unknown, schema: unknown, options?: unknown): Promise<unknown> };

/**
 * Python's `Tool.inputSchema` is a plain dict, so a server that omits `"type"` still lists its tools
 * (the normaliser adds `type: object` later). The SDK requires the literal: for tools/list only,
 * validate with the missing `type` filled in, then hand back the schema as the server sent it.
 */
export function lenientToolsList(client: object, strict: unknown): void {
  const c = client as Requester;
  const request = c.request.bind(c);
  const lenient = {
    safeParse(data: unknown): ParseResult {
      const tools = isPlainObject(data) && Array.isArray(data.tools) ? data.tools : [];
      const untyped = new Set<number>();
      const filled = tools.map((t: unknown, i: number) => {
        if (!isPlainObject(t) || !isPlainObject(t.inputSchema) || "type" in t.inputSchema) return t;
        untyped.add(i);
        return { ...t, inputSchema: { ...t.inputSchema, type: "object" } };
      });
      const r = (strict as SafeParser).safeParse(
        untyped.size ? { ...(data as object), tools: filled } : data,
      );
      if (r.success) {
        const parsed = (r.data as { tools: { inputSchema: Record<string, unknown> }[] }).tools;
        for (const i of untyped) delete parsed[i]?.inputSchema.type;
      }
      return r;
    },
    parse(data: unknown): unknown {
      const r = this.safeParse(data);
      if (!r.success) throw r.error;
      return r.data;
    },
  };
  c.request = (req, schema, options) => request(req, schema === strict ? lenient : schema, options);
}

/** Base class for MCP servers that talk to the server through an SDK client session. */
export abstract class MCPServerWithClientSession extends MCPServer {
  /** The connected client session, or `null` before `connect()` / after `cleanup()`. */
  session: MCPClientSession | null = null;
  serverInitializeResult: ServerInitializeResult | null = null;
  cacheToolsList: boolean;
  validateOnConnect: boolean;
  clientSessionTimeoutSeconds: number | null;
  maxRetryAttempts: number;
  retryBackoffSecondsBase: number;
  toolFilter: ToolFilter;
  /** This server's tool-catalogue trust settings (never null). */
  trustConfig: ToolTrustConfig;
  /** True when the next `listTools()` must fetch; always true at startup. */
  cacheDirty = true;
  /** Handles session notifications: ours first (list_changed), then the caller's. */
  readonly messageHandler: (message: MCPSessionMessage) => Promise<void>;

  private toolsList: MCPTool[] | null = null;
  private readonly callerMessageHandler: MCPMessageHandler | null;
  private readonly trust: CatalogueTrust;
  private client: { close(): Promise<void> } | null = null;
  private transport: MCPTransport | null = null;
  /** Exact tools/list schemas from the wire, for the pinning digests; transports feed it. */
  protected readonly exactSchemas: ExactSchemaTap = new ExactSchemaTap();
  private cleanupCalled = false;
  private activeCalls = 0;
  private drained: { promise: Promise<void>; resolve: () => void } | null = null;

  constructor(options: MCPServerWithClientSessionOptions = {}) {
    super({
      useStructuredContent: options.useStructuredContent ?? false,
      contextConfig: options.contextConfig ?? null,
    });
    this.cacheToolsList = options.cacheToolsList ?? false;
    const timeout = options.clientSessionTimeoutSeconds;
    this.clientSessionTimeoutSeconds = timeout === undefined ? 5 : timeout;
    this.toolFilter = options.toolFilter ?? null;
    this.maxRetryAttempts = options.maxRetryAttempts ?? 0;
    this.retryBackoffSecondsBase = options.retryBackoffSecondsBase ?? 1.0;
    this.callerMessageHandler = options.messageHandler ?? null;
    this.validateOnConnect = options.validateOnConnect ?? false;
    this.trustConfig = options.trustConfig || new ToolTrustConfig();
    this.trust = new CatalogueTrust(this);
    this.messageHandler = (message) => this.handleSessionMessage(message);
  }

  /** Create the SDK transport for this server (loads the optional SDK lazily). */
  protected abstract createTransport(): Promise<MCPTransport>;

  /** Close the transport; streamable HTTP terminates its session first. */
  protected async closeClient(client: { close(): Promise<void> }): Promise<void> {
    await client.close();
  }

  /** Invalidate the tools cache. */
  invalidateToolsCache(): void {
    this.cacheDirty = true;
  }

  private requestOptions(): MCPRequestOptions | undefined {
    const s = this.clientSessionTimeoutSeconds;
    return s ? { timeout: s * 1000 } : undefined;
  }

  private requireSession(): MCPClientSession {
    if (!this.session) throw new MCPError(NOT_CONNECTED, { serverName: this.name });
    return this.session;
  }

  private async handleSessionMessage(message: MCPSessionMessage): Promise<void> {
    // Ours runs first: a caller's handler raising must not disable cache invalidation.
    try {
      if (message?.method === "notifications/tools/list_changed") {
        logger.info(
          "MCP server '%s' announced a tool-list change; the catalogue will be re-fetched and re-checked.",
          this.name,
        );
        this.cacheDirty = true;
      }
    } catch (e) {
      logger.warning("Could not inspect MCP session message from '%s': %s", this.name, e);
    }
    if (this.callerMessageHandler !== null) await this.callerMessageHandler(message);
  }

  private async runWithRetries<T>(func: () => Promise<T>): Promise<T> {
    let attempts = 0;
    for (;;) {
      try {
        return await func();
      } catch (e) {
        if (!isTransient(e)) throw e; // permanent error: don't retry
        attempts += 1;
        if (this.maxRetryAttempts !== -1 && attempts > this.maxRetryAttempts) throw e;
        await sleep(this.retryBackoffSecondsBase * 2 ** (attempts - 1) * 1000);
      }
    }
  }

  /** Connect to the server; failures other than an unreviewed catalogue become `MCPConnectionError`. */
  async connect(): Promise<void> {
    // A reconnect may reach a different server process: the cached catalogue is stale (F3).
    this.cacheDirty = true;
    try {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { ListToolsResultSchema, ToolListChangedNotificationSchema } = await import(
        "@modelcontextprotocol/sdk/types.js"
      );
      this.transport = await this.createTransport();
      const client = new Client({ name: "continuum", version: VERSION }, { capabilities: {} });
      client.setNotificationHandler(ToolListChangedNotificationSchema, (n) =>
        this.messageHandler(n),
      );
      const caller = this.callerMessageHandler;
      if (caller !== null) client.fallbackNotificationHandler = async (n) => caller(n);
      this.client = client;
      lenientToolsList(client, ListToolsResultSchema);
      this.exactSchemas.wrapSession(client as unknown as MCPClientSession);
      await client.connect(this.transport as never, this.requestOptions());
      this.serverInitializeResult = {
        serverInfo: client.getServerVersion(),
        capabilities: client.getServerCapabilities(),
        instructions: client.getInstructions(),
      };
      this.session = client as unknown as MCPClientSession;
      if (this.validateOnConnect) await this.listTools();
    } catch (e) {
      if (e instanceof MCPServerUnreviewedError) {
        // Not a connection problem: the message names the command that fixes it.
        await this.cleanup();
        throw e;
      }
      logger.error("Error initializing MCP server: %s", e);
      await this.cleanup();
      throw new MCPConnectionError(`Failed to connect to MCP server: ${pyStr(e)}`, {
        serverName: this.name,
        originalError: e instanceof Error ? e : null,
      });
    }
  }

  /** List the tools: fetch (or cache) -> tripwire -> clean -> trust gate -> tool filter. */
  async listTools(metadata: Record<string, unknown> | null = null): Promise<MCPTool[]> {
    const session = this.requireSession();
    let tools: MCPTool[];
    if (this.cacheToolsList && !this.cacheDirty && this.toolsList && this.toolsList.length > 0) {
      tools = this.toolsList;
    } else {
      const result = await this.runWithRetries(() =>
        session.listTools(undefined, this.requestOptions()),
      );
      // Digest BEFORE cleaning, so toggling invisible characters still trips the wire.
      const event = this.trust.checkToolDigests(result.tools);
      // Gate after cleaning (the text the model reads) and before the cache.
      this.toolsList = this.trust.applyTrustPolicy(
        result.tools.map(cleanTool),
        event,
        result.tools,
      );
      this.cacheDirty = false;
      this.trust.reportToolChange(event);
      tools = this.toolsList;
    }
    if (this.toolFilter !== null) return this.applyToolFilter(tools, metadata);
    return tools;
  }

  private async applyToolFilter(
    tools: MCPTool[],
    metadata: Record<string, unknown> | null,
  ): Promise<MCPTool[]> {
    const filter: unknown = this.toolFilter;
    if (isPlainObject(filter)) {
      const f = filter as ToolFilterStatic;
      let out = tools;
      if ("allowedToolNames" in f) out = out.filter((t) => f.allowedToolNames?.includes(t.name));
      if ("blockedToolNames" in f) out = out.filter((t) => !f.blockedToolNames?.includes(t.name));
      return out;
    }
    if (typeof filter !== "function") {
      throw new ValidationError("Tool filter must be callable for dynamic filtering");
    }
    const context = { serverName: this.name, metadata };
    const out: MCPTool[] = [];
    for (const tool of tools) {
      try {
        if (await filter(context, tool)) out.push(tool);
      } catch (e) {
        // On error, exclude the tool for safety.
        logger.error(
          "Error applying tool filter to tool '%s' on server '%s': %s",
          tool.name,
          this.name,
          e,
        );
      }
    }
    return out;
  }

  /** Invoke a tool; tracked so `cleanup()` can drain in-flight calls. */
  async callTool(toolName: string, args: Record<string, unknown> | null): Promise<CallToolResult> {
    const session = this.requireSession();
    // Synchronous increment before any await: cleanup() sees this call.
    this.activeCalls += 1;
    if (this.drained === null) {
      let resolve = () => {};
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      this.drained = { promise, resolve };
    }
    try {
      return await this.runWithRetries(() =>
        session.callTool(
          { name: toolName, arguments: args ?? undefined },
          undefined,
          this.requestOptions(),
        ),
      );
    } catch (e) {
      if (!isJsonError(e)) throw e;
      const errorMsg = pyStr(e);
      logger.error(
        "❌ MCP server '%s' returned invalid JSON response for tool '%s': %s",
        this.name,
        toolName,
        errorMsg,
        logOpts({
          extra: {
            tool_name: toolName,
            server_name: this.name,
            error_type: (e as Error).name,
            is_json_error: true,
          },
        }),
      );
      throw new MCPError(
        `Invalid JSON response from MCP server '${this.name}' for tool '${toolName}': ${errorMsg}`,
        { serverName: this.name, toolName, originalError: e as Error },
      );
    } finally {
      this.activeCalls -= 1;
      if (this.activeCalls === 0) {
        this.drained?.resolve();
        this.drained = null;
      }
    }
  }

  /** List the prompts available on the server. */
  async listPrompts(): Promise<ListPromptsResult> {
    return this.requireSession().listPrompts(undefined, this.requestOptions());
  }

  /** Get a specific prompt from the server. */
  async getPrompt(
    name: string,
    args: Record<string, unknown> | null = null,
  ): Promise<GetPromptResult> {
    return this.requireSession().getPrompt(
      { name, arguments: args ?? undefined },
      this.requestOptions(),
    );
  }

  /** List the resources available on the server. */
  async listResources(): Promise<Resource[]> {
    return (await this.requireSession().listResources(undefined, this.requestOptions())).resources;
  }

  /** Read a resource by URI; the first text content, or `""`. */
  async readResource(uri: string): Promise<string> {
    const result = await this.requireSession().readResource({ uri }, this.requestOptions());
    for (const item of result.contents) {
      if (typeof item.text === "string") return item.text;
    }
    return "";
  }

  /**
   * Drain in-flight calls (up to 30 s), then close. Idempotent: the flag stays set, so a cleanup
   * after a reconnect is a no-op (Python quirk, preserved).
   */
  async cleanup(): Promise<void> {
    if (this.cleanupCalled) return;
    this.cleanupCalled = true;

    if (this.activeCalls > 0 && this.drained !== null) {
      logger.debug(
        "MCP cleanup: waiting for %s in-flight call(s) to complete on server '%s'",
        this.activeCalls,
        this.name,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        this.drained.promise.then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), DRAIN_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        logger.warning(
          "MCP cleanup: timed out waiting for in-flight calls to drain on server '%s' (%s still active)",
          this.name,
          this.activeCalls,
        );
      }
    }

    try {
      if (this.client !== null) await this.closeClient(this.client);
      else await this.transport?.close();
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        logger.debug("MCP cleanup cancelled during shutdown, continuing...");
      } else {
        logger.error("Error cleaning up server: %s", e);
      }
    } finally {
      this.session = null;
      this.client = null;
      this.transport = null;
    }
  }

  /** The SDK transport of the current connection (for subclasses' close hooks). */
  protected get currentTransport(): MCPTransport | null {
    return this.transport;
  }
}
