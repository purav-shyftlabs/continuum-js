// Ported from playground/gateway-multi-agent-shop/workflows.py (_BaseWorkflow): the init and
// teardown every mode shares. Identical logic to multi-agent-shop's workflows, with gatewayMode
// passed to every agent so the Smart Gateway can route each independently.
import {
  AgentRunner,
  type AgentTool,
  type BaseAgent,
  RunnerConfig,
} from "@shyftlabs/continuum-agent";
import { getLogger, type IContainer } from "@shyftlabs/continuum-core";
import { type Container, getContainer, getLifecycleManager } from "@shyftlabs/continuum-runtime";
import {
  MCPServerStreamableHttp,
  MCPUtil,
  ToolContextConfig,
  ToolContextVariable,
  ToolExecutor,
} from "@shyftlabs/continuum-tools";
import { defaultConfig, type WorkflowShopConfig } from "../config.ts";

export const logger: ReturnType<typeof getLogger> = getLogger("workflows");

type Dict = Record<string, unknown>;
type Lifecycle = ReturnType<typeof getLifecycleManager>;

export class BaseWorkflow {
  /** True on the System One modes (they append what System One decided to each reply). */
  static systemOne = false;

  config: WorkflowShopConfig;
  _lifecycle: Lifecycle | null = null;
  _container: Container | null = null;
  _mcpServer: MCPServerStreamableHttp | null = null;
  _toolExecutor: ToolExecutor | null = null;
  _tools: AgentTool[] = [];
  _runner: AgentRunner | null = null;
  _agent: BaseAgent | null = null;
  _initialized = false;

  constructor(config: WorkflowShopConfig | null = null) {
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
    this._buildWorkflow();
    this._runner = new AgentRunner({
      container: this._container as unknown as IContainer,
      toolExecutor: this._toolExecutor as never,
      config: new RunnerConfig({ defaultMaxTurns: this.config.maxTurns }),
    });
    this._initialized = true;
    logger.info("✓ %s ready (gateway_mode=%r)", this.constructor.name, this.config.gatewayMode);
  }

  async _connectMcp(): Promise<void> {
    logger.info("Connecting to MCP: %s", this.config.mcpUrl);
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
    this._tools = (await MCPUtil.getFunctionTools(this._mcpServer)) as unknown as Dict[];
    // Strip injected parameters from schemas so the LLM never sees them as required fields and
    // doesn't ask the user for values the executor provides.
    const injected = new Set(["session_id"]);
    for (const toolDef of this._tools as Dict[]) {
      const params = ((toolDef.function as Dict | undefined)?.parameters ?? {}) as Dict;
      const props = (params.properties ?? {}) as Dict;
      for (const p of injected) delete props[p];
      params.required = ((params.required ?? []) as string[]).filter((r) => !injected.has(r));
    }
    this._toolExecutor = new ToolExecutor({ toolRegistry: new Map([[this._mcpServer, null]]) });
    await this._toolExecutor.initialize();
    logger.info("✓ %s tools: %s", this._tools.length, toolNames(this._tools).join(", "));
  }

  _buildWorkflow(): void {
    throw new Error("NotImplementedError");
  }

  async chat(message: string, userId: string, conversationId: string): Promise<string> {
    if (!this._initialized) await this.initialize();

    const namespace = this._mcpServer ? this._mcpServer.name : "gateway-multi-agent-shop";
    const cartSessionId = `${userId}:${conversationId}`;
    this._toolExecutor?.contextState.set(namespace, "session_id", cartSessionId);

    let sessionId: string | null = null;
    const sc = this.config.enableSession ? this._container?.sessionClient : null;
    if (sc?.isEnabled) {
      try {
        sessionId = await sc.getOrCreateSession(null, userId, conversationId);
        const service = this._runner?._sessionService;
        if (service) {
          const existing = await service.loadToolContextState(sessionId);
          existing.set(namespace, "session_id", cartSessionId);
          await service.saveToolContextState(sessionId, existing);
        }
      } catch (e) {
        logger.warning("Session init failed: %s", e);
      }
    }

    try {
      // Every workflow shop goes through runner.run(), which dispatches a workflow agent to its
      // execute() instead of flattening it into one bare LLM call.
      const response = await (this._runner as AgentRunner).run(this._agent as BaseAgent, message, {
        sessionId,
        userId,
        conversationId,
      });
      return response.content || "";
    } catch (e) {
      logger.error("Chat error: %s", e);
      return `Error: ${errorText(e)}`;
    }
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

  get tools(): AgentTool[] {
    return this._tools;
  }
}

/** Python `str(e)`: the message alone. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The LLM-facing tool names, "?" for a definition without one. */
export function toolNames(tools: AgentTool[]): string[] {
  return tools.map((t) => (((t as Dict).function as Dict | undefined)?.name as string) ?? "?");
}
