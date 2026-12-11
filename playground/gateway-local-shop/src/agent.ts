// Ported from playground/gateway-local-shop/agent.py: the Local Shop Agent, a single agent using
// MCPServerStreamableHttp (HTTP transport) against the local MCP server.
import { randomUUID } from "node:crypto";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentMemoryScope,
  AgentRunner,
  BaseAgent,
  EventType,
  RunnerConfig,
} from "@shyftlabs/continuum-agent";
import {
  getLogger,
  InsecureConfigurationError,
  InvalidIdentifierError,
  logId,
  pyJsonDumps,
  validateConversationId,
  validateUserId,
} from "@shyftlabs/continuum-core";
import type { ToolDefinition } from "@shyftlabs/continuum-llm";
import { timingTurn } from "@shyftlabs/continuum-llm-openai";
import {
  type Container,
  getContainer,
  getLifecycleManager,
  type OrchestratorLifecycle,
} from "@shyftlabs/continuum-runtime";
import {
  MCPServerStreamableHttp,
  type MCPToolArtifact,
  NAMESPACE_SEPARATOR,
  ToolContextConfig,
  ToolContextVariable,
  ToolExecutor,
} from "@shyftlabs/continuum-tools";
import { ToolAttentionConfig } from "@shyftlabs/continuum-tools/attention";
import { defaultConfig, type ShopConfig } from "./config.ts";

const logger = getLogger("agent");

type Dict = Record<string, unknown>;

/**
 * Server tools that are supposed to carry a total (server.ts). add_to_cart is deliberately absent:
 * it returns only a message and cart_size, so gating it would fire the "NO totals" warning on every add.
 */
export const CART_TOOLS: Set<string> = new Set(["view_cart", "checkout"]);
const TOTAL_KEYS = new Set([
  "total",
  "subtotal",
  "total_cents",
  "subtotal_cents",
  "taxes",
  "tax_cents",
]);

const TURN_QUESTION_MAX = 120;

/** Short, unique id for one user question. */
export const newTurnId = (): string => randomUUID().replaceAll("-", "").slice(0, 12);

/**
 * What the timing rollup needs to be readable. The question is truncated: it is repeated on every
 * record of the turn, and a long paste would dominate the log.
 */
export function turnMeta(message: string, config: ShopConfig, entrypoint: string): Dict {
  const q = message.split(/\s+/).filter(Boolean).join(" ");
  const chars = [...q];
  return {
    question:
      chars.slice(0, TURN_QUESTION_MAX).join("") + (chars.length > TURN_QUESTION_MAX ? "…" : ""),
    agent_model: config.agentModel,
    entrypoint,
  };
}

/**
 * Strip the MCP namespace prefix from an LLM-facing tool name ("shop__view_cart"). Only the
 * configured prefix is removed, so a tool whose own name contains "__" survives intact.
 */
export function rawToolName(toolName: string): string {
  const prefix = `${defaultConfig.mcpServerName}${NAMESPACE_SEPARATOR}`;
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}

const pick = (d: Dict, keep: (k: string) => boolean): Dict =>
  Object.fromEntries(Object.entries(d).filter(([k]) => keep(k)));

/** ToolExecutor that adds cart-specific debug logging after each tool call. */
export class CartDebugToolExecutor extends ToolExecutor {
  override onToolResult(toolName: string, _result: string, artifact: MCPToolArtifact | null): void {
    const name = rawToolName(toolName);
    const sc = (artifact?.structuredContent ?? null) as Dict | null;

    if (sc && Object.keys(sc).length > 0) {
      const totalFields = pick(sc, (k) => TOTAL_KEYS.has(k));
      if (Object.keys(totalFields).length) {
        logger.info("💰 %s structuredContent totals: %s", name, totalFields);
      }
      const items = sc.items ?? sc.cart_items;
      if (Array.isArray(items) && items.length) {
        const sample = pick(items[0] as Dict, (k) => /price|total/i.test(k));
        logger.info(
          "🛒 %s cart: items_count=%s, sample_price_fields=%s, structuredContent_keys=%s",
          name,
          items.length,
          sample,
          Object.keys(sc),
        );
      }
    }

    if (CART_TOOLS.has(name) && sc && Object.keys(sc).length > 0) {
      const llmTotals = pick(sc, (k) => /total|subtotal|tax/i.test(k));
      if (Object.keys(llmTotals).length) {
        logger.info("📤 %s sending to LLM (structuredContent): totals=%s", name, llmTotals);
      } else {
        logger.warning(
          "⚠️ %s structuredContent has NO totals for LLM! Keys: %s",
          name,
          Object.keys(sc),
        );
      }
    }
  }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const sse = (payload: Dict): string => `data: ${pyJsonDumps(payload)}\n\n`;

export class LocalShopAgent {
  config: ShopConfig;
  _container: Container | null = null;
  _lifecycle: OrchestratorLifecycle | null = null;
  _mcpServer: MCPServerStreamableHttp | null = null;
  _toolExecutor: ToolExecutor | null = null;
  _agent: BaseAgent | null = null;
  _runner: AgentRunner | null = null;
  _tools: ToolDefinition[] = [];
  _resourceContext = "";
  _initialized = false;

  constructor(config?: ShopConfig | null) {
    this.config = config ?? defaultConfig;
  }

  async initialize(): Promise<void> {
    if (this._initialized) return;
    this._lifecycle = getLifecycleManager({
      failOnUnhealthy: false,
      verifyConnections: true,
      enableSignalHandlers: false,
    });
    await this._lifecycle.initialize();
    this._container = getContainer();

    await this._connectMcp();
    this._createAgent();

    this._runner = new AgentRunner({
      container: this._container,
      toolExecutor: this._toolExecutor,
      config: new RunnerConfig({ defaultMaxTurns: this.config.maxTurns }),
    });
    this._runner.registerAgent(this._agent as BaseAgent);
    this._initialized = true;
    logger.info("✓ LocalShopAgent ready! (llm model used: %s)", this.config.agentModel);
  }

  async _connectMcp(): Promise<void> {
    logger.info("Connecting to MCP server: %s", this.config.mcpUrl);
    const contextConfig = new ToolContextConfig({
      variables: [
        new ToolContextVariable({
          name: "session_id",
          injectInto: ["add_to_cart", "view_cart", "checkout"],
        }),
      ],
      autoCaptureCommon: false,
    });
    this._mcpServer = new MCPServerStreamableHttp(
      { url: this.config.mcpUrl },
      {
        name: this.config.mcpServerName,
        clientSessionTimeoutSeconds: this.config.mcpTimeout,
        contextConfig,
      },
    );
    await this._mcpServer.connect();

    this._toolExecutor = new CartDebugToolExecutor({
      toolRegistry: new Map([[this._mcpServer, null]]),
    });
    await this._toolExecutor.initialize();

    this._tools = this._toolExecutor.getToolDefinitions();
    // Strip injected parameters from schemas so the LLM never sees them as required fields and
    // doesn't ask the user for values the executor provides.
    const injected = new Set(["session_id"]);
    for (const toolDef of this._tools) {
      const params = (toolDef.function.parameters ?? {}) as Dict;
      const props = (params.properties ?? {}) as Dict;
      for (const p of injected) delete props[p];
      params.required = ((params.required ?? []) as string[]).filter((r) => !injected.has(r));
    }
    const names = this._tools.map((t) => t.function.name);
    logger.info("✓ Discovered %s tools: %s", this._tools.length, names.join(", "));

    await this._fetchResources();
  }

  async _fetchResources(): Promise<void> {
    try {
      const server = this._mcpServer as MCPServerStreamableHttp;
      const catalogue = await server.readResource("shop://catalogue");
      const categories = await server.readResource("shop://categories");
      this._resourceContext = `Product catalogue:\n${catalogue}\n\nCategories:\n${categories}`;
      logger.info("✓ Loaded shop resources (catalogue + categories)");
    } catch (e) {
      logger.warning("Could not load shop resources: %s", errText(e));
    }
  }

  _createAgent(): void {
    const memoryClient = this._container ? this._container.memoryClient : null;
    const memoryEnabled = Boolean(this.config.enableMemory && memoryClient?.isEnabled);

    this._agent = new BaseAgent({
      name: this.config.agentName,
      instructions: this.config.systemInstructions,
      model: this.config.agentModel,
      temperature: this.config.agentTemperature,
      // A commented-out field degrades to "no extra params" rather than crashing at startup.
      extraBody: this.config.extraBody ?? null,
      gatewayMode: this.config.gatewayMode,
      tools: this._tools,
      toolExecutor: this._toolExecutor,
      memoryConfig: new AgentMemoryConfig({
        searchMemories: memoryEnabled,
        storeMemories: memoryEnabled,
        searchScope: AgentMemoryScope.USER,
        storeScope: AgentMemoryScope.USER,
        searchLimit: 5,
        extractionPrompt:
          "You are a memory extraction system for a pet shop assistant. " +
          "Only extract long-term facts about the user's pets, animal preferences, " +
          "favourite products, or dietary needs. " +
          "Do NOT store transient actions like adding to cart, checkout requests, " +
          "or one-off searches. Do NOT store unrelated personal facts (e.g. favourite colour).",
      }),
      config: new AgentConfig({
        maxTurns: this.config.maxTurns,
        logToSession: this.config.enableSession,
        // Tool-attention: local-shop has ~5 tools so minTools=3 triggers; top-3 promoted per turn.
        toolAttention: new ToolAttentionConfig({ k: 3, minTools: 3 }),
      }),
    });
  }

  /**
   * Validate ids, seed the cart session id and open the Redis session. Returns the session id, or
   * an error string to show the user (fail closed on an insecure session config).
   */
  async _prepare(
    userId: string,
    conversationId: string,
    logSession: boolean,
  ): Promise<{ ids: [string, string]; sessionId: string | null } | { error: string }> {
    let uid: string;
    let cid: string;
    try {
      uid = validateUserId(userId) as string;
      cid = validateConversationId(conversationId) as string;
    } catch (e) {
      if (!(e instanceof InvalidIdentifierError)) throw e;
      logger.warning("Rejected invalid identifier: %s", e.message);
      return { error: e.message };
    }
    const namespace = this._mcpServer ? this._mcpServer.name : "local-shop";
    const cartSessionId = `${uid}:${cid}`;
    // Seed in-memory context (works when the session service is disabled).
    this._toolExecutor?.contextState.set(namespace, "session_id", cartSessionId);

    let sessionId: string | null = null;
    const sessionClient = this._container?.sessionClient;
    if (sessionClient?.isEnabled) {
      try {
        sessionId = await sessionClient.getOrCreateSession(null, uid, cid);
        // logId, not the raw id: with SESSION_HASH_IDS=false (the default) a session id is
        // "c:<conversation>:u:<user_id>", so printing it printed the user; and the SDK's own
        // "Session ready:" line renders it as id#..., so this line must too or they cannot be joined.
        if (logSession) logger.info("✓ Active Session ID: %s", logId(sessionId));
        // The runner loads tool context from Redis and overwrites the in-memory context_state,
        // so cart_session_id must be persisted to Redis before run() is called.
        const service = (this._runner as AgentRunner)._sessionService;
        const existing = await service.loadToolContextState(sessionId);
        existing.set(namespace, "session_id", cartSessionId);
        await service.saveToolContextState(sessionId, existing);
      } catch (e) {
        if (e instanceof InsecureConfigurationError) {
          // Fail closed: a weak/blank data-store secret is an operator config error.
          logger.error("Insecure session config for user %s: %s", logId(uid), errText(e));
          return { error: errText(e) };
        }
        logger.warning("Session init failed for user %s: %s", logId(uid), errText(e));
      }
    }
    return { ids: [uid, cid], sessionId };
  }

  async chat(message: string, userId: string, conversationId: string): Promise<string> {
    if (!this._initialized) await this.initialize();
    const prep = await this._prepare(userId, conversationId, true);
    if ("error" in prep) return `Error: ${prep.error}`;

    // One user question fans out into several gateway calls; the shared turn id adds them back
    // up. Inert unless CONTINUUM_TIMING_LOG is set.
    try {
      const response = await timingTurn(newTurnId(), turnMeta(message, this.config, "chat"), () =>
        (this._runner as AgentRunner).run(this._agent as BaseAgent, message, {
          sessionId: prep.sessionId,
          userId: prep.ids[0],
        }),
      );
      return response.content || "";
    } catch (e) {
      logger.error("Chat error: %s", errText(e));
      return `Error: ${errText(e)}`;
    }
  }

  async *chatStream(
    message: string,
    userId: string,
    conversationId: string,
  ): AsyncGenerator<string, void, undefined> {
    if (!this._initialized) await this.initialize();
    const prep = await this._prepare(userId, conversationId, false);
    if ("error" in prep) {
      yield sse({ type: "error", error: prep.error });
      return;
    }
    yield sse({ type: "start", session_id: prep.sessionId, user_id: prep.ids[0] });

    // The run is pumped inside timingTurn (AsyncLocalStorage does not follow a generator that
    // is resumed from outside), and its lines are handed over through a queue.
    const queue: string[] = [];
    let finished = false;
    let wake: (() => void) | null = null;
    const push = (line: string): void => {
      queue.push(line);
      wake?.();
    };
    const pump = timingTurn(
      newTurnId(),
      turnMeta(message, this.config, "chat_stream"),
      async () => {
        try {
          const events = (this._runner as AgentRunner).runStream(
            this._agent as BaseAgent,
            message,
            {
              sessionId: prep.sessionId,
              userId: prep.ids[0],
            },
          );
          for await (const event of events) {
            const data = event.data as Dict;
            if (event.type === EventType.CONTENT_DELTA) {
              const content = data.content ?? "";
              if (content) push(sse({ type: "content", content }));
            } else if (event.type === EventType.TOOL_CALL_START) {
              push(sse({ type: "tool_call", tool_name: data.tool_name ?? "", status: "start" }));
            } else if (event.type === EventType.TOOL_CALL_END) {
              push(sse({ type: "tool_call", tool_name: data.tool_name ?? "", status: "end" }));
            } else if (event.type === EventType.RUN_ERROR) {
              push(sse({ type: "error", error: data.error ?? "Unknown error" }));
              break;
            } else if (event.type === EventType.RUN_END) {
              push(sse({ type: "done" }));
              break;
            }
          }
        } catch (e) {
          logger.error("Stream error: %s", errText(e));
          push(sse({ type: "error", error: errText(e) }));
        } finally {
          finished = true;
          wake?.();
        }
      },
    );
    while (queue.length || !finished) {
      const line = queue.shift();
      if (line !== undefined) yield line;
      else await new Promise<void>((r) => (wake = r));
      wake = null;
    }
    await pump;
  }

  async close(): Promise<void> {
    if (this._mcpServer) {
      try {
        await this._mcpServer.cleanup();
      } catch {
        // best effort, as in Python
      }
    }
    if (this._lifecycle) await this._lifecycle.shutdown();
  }

  get tools(): ToolDefinition[] {
    return this._tools;
  }
}

export async function createShopAgent(): Promise<LocalShopAgent> {
  const agent = new LocalShopAgent();
  await agent.initialize();
  return agent;
}
