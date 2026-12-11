// Ported from playground/headroom-compression-incident-desk/agent.py @ continuum 2.1.0.
//
// Incident Desk agent: the Headroom glassbox. An ordinary MCP agent (BaseAgent + AgentRunner +
// MCP tools) whose chat() returns, alongside the answer, everything Headroom did during the run:
//   * tokens before/after and % saved on the LAST LLM call of the run (the one that carried the
//     big tool payload), read from getHeadroomCompressor().lastStats
//   * the transforms Headroom applied
//   * CCR hashes newly issued during the run (delta of issuedHashes)
//   * every continuum_headroom_retrieve call the model made (hash + chars returned), read back
//     from the run's message list: retrieve is INTERCEPTED in the tool loop, so it never appears
//     in tool events
//   * the run's compression totals (LLM calls compressed, tokens removed)
// The rig only CONSUMES shipped SDK API.
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  type AgentRunnerOptions,
  BaseAgent,
  EventType,
  RunnerConfig,
} from "@shyftlabs/continuum-agent";
import { getLogger, settings } from "@shyftlabs/continuum-core";
import {
  getHeadroomCompressor,
  type HeadroomMessage,
  RETRIEVE_TOOL_NAME,
  resetHeadroomCompressor,
} from "@shyftlabs/continuum-headroom";
import type { ToolDefinition } from "@shyftlabs/continuum-llm";
import {
  getContainer,
  getLifecycleManager,
  type OrchestratorLifecycle,
} from "@shyftlabs/continuum-runtime";
import { MCPServerStreamableHttp, ToolExecutor } from "@shyftlabs/continuum-tools";
import { defaultConfig, type IncidentConfig, SIDECAR_BASE } from "./config.ts";

const logger = getLogger("incident_desk.agent");

type Dict = Record<string, unknown>;

/** A `retrieve_calls` entry: the hash the model asked for and the chars it got back. */
export interface RetrieveCall {
  hash: string;
  chars: number;
}

/** The chat payload (`/chat`, `/chat-rag` and the stream's `done` event). */
export interface ChatResult {
  response: string;
  tools_called: string[];
  retrieve_calls: RetrieveCall[];
  headroom: Dict;
}

/** Test seam: runner options replace the lifecycle-built container (no SDK startup). */
export interface IncidentAgentOptions {
  runnerOptions?: AgentRunnerOptions;
}

/** Walk the run's messages: regular tools called, and every retrieve call. */
export function extractCalls(messages: readonly Dict[]): [string[], RetrieveCall[]] {
  const toolsCalled: string[] = [];
  const retrieves: RetrieveCall[] = [];
  const retrieveIds = new Map<string, string>(); // tool_call_id -> hash
  for (const m of messages) {
    for (const tc of (m.tool_calls as Dict[] | null | undefined) ?? []) {
      const fn = (tc.function ?? {}) as Dict;
      const name = fn.name as string | undefined;
      if (!name) continue;
      if (name === RETRIEVE_TOOL_NAME) {
        let h = "?";
        try {
          h = String((JSON.parse((fn.arguments as string) || "{}") as Dict).hash ?? "?");
        } catch {}
        retrieveIds.set(String(tc.id ?? ""), h);
      } else toolsCalled.push(name);
    }
    if (m.role === "tool") {
      const hash = retrieveIds.get(m.tool_call_id as string);
      if (hash !== undefined) retrieves.push({ hash, chars: [...String(m.content ?? "")].length });
    }
  }
  return [toolsCalled, retrieves];
}

/**
 * Start-of-run snapshot: capture issued hashes and reset per-run counters. When Headroom is
 * disabled, touch nothing (no compressor is constructed), so a disabled run involves Headroom
 * zero times.
 */
export function headroomRunBegin(): Set<string> {
  if (!settings.headroomEnabled) return new Set();
  const comp = getHeadroomCompressor();
  const hashes = new Set(comp.issuedHashes);
  comp.resetRunCounters();
  return hashes;
}

// Message snapshots for the glassbox (content, its length, tool-call count, tool_call_id).
function snap(msgs: readonly HeadroomMessage[] | null): Dict[] {
  return (msgs ?? []).map((m) => {
    const entry: Dict = { role: m.role ?? "?" };
    if (m.content != null) {
      const s = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      entry.content = s;
      entry.content_len = [...s].length;
    }
    const tcs = m.tool_calls as unknown[] | null | undefined;
    if (tcs?.length) entry.tool_calls = tcs.length;
    if (m.tool_call_id) entry.tool_call_id = m.tool_call_id;
    return entry;
  });
}

/** The per-run glassbox: `{enabled: false}` when Headroom is off. */
export function headroomGlassbox(hashesBefore: ReadonlySet<string>): Dict {
  if (!settings.headroomEnabled) return { enabled: false };
  const comp = getHeadroomCompressor();
  const stats = comp.lastStats;
  // Run total = sum of every apply() this run (the sidecar's /stats aggregates and lags).
  const totals = comp.runTotals;
  return {
    new_hashes: [...comp.issuedHashes].filter((h) => !hashesBefore.has(h)).sort(),
    sidecar_delta: { llm_calls_compressed: totals.calls, tokens_removed: totals.tokens_removed },
    // null: sidecar down / fail-open, or nothing compressed yet
    last_call: stats
      ? {
          tokens_before: stats.tokensBefore,
          tokens_after: stats.tokensAfter,
          pct_saved: Math.round((1 - stats.compressionRatio) * 1000) / 10,
          transforms: [...stats.transformsApplied],
        }
      : null,
    messages_before: snap(comp.lastMessagesBefore),
    messages_after: snap(comp.lastMessagesAfter),
  };
}

/** The incident desk agent with its glassbox. */
export class IncidentAgent {
  readonly config: IncidentConfig;
  private readonly options: IncidentAgentOptions;
  private lifecycle: OrchestratorLifecycle | null = null;
  private mcpServer: MCPServerStreamableHttp | null = null;
  private agent: BaseAgent | null = null;
  private runner: AgentRunner | null = null;
  tools: ToolDefinition[] = [];
  initialized = false;

  constructor(config: IncidentConfig = defaultConfig, options: IncidentAgentOptions = {}) {
    this.config = config;
    this.options = options;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    let runnerOptions = this.options.runnerOptions;
    if (!runnerOptions) {
      this.lifecycle = getLifecycleManager({
        failOnUnhealthy: false,
        verifyConnections: false,
        enableSignalHandlers: false,
      });
      await this.lifecycle.initialize();
      runnerOptions = { container: getContainer() };
    }
    this.mcpServer = new MCPServerStreamableHttp(
      { url: this.config.mcpUrl },
      { name: this.config.mcpServerName, clientSessionTimeoutSeconds: this.config.mcpTimeout },
    );
    await this.mcpServer.connect();
    const toolExecutor = new ToolExecutor({ toolRegistry: new Map([[this.mcpServer, null]]) });
    await toolExecutor.initialize();
    this.tools = toolExecutor.getToolDefinitions();
    const names = this.tools.map((t) => t.function.name);
    logger.info("✓ Discovered %d tools: %s", this.tools.length, names.join(", "));

    this.agent = new BaseAgent({
      name: this.config.agentName,
      instructions: this.config.systemInstructions,
      model: this.config.model,
      temperature: this.config.temperature,
      tools: this.tools,
      toolExecutor,
      // Memory OFF: with it on, mem0 injects a "User profile" system message from whatever
      // earlier demos stored for this user id. This rig tests Headroom only.
      memoryConfig: new AgentMemoryConfig({ searchMemories: false, storeMemories: false }),
      config: new AgentConfig({ maxTurns: this.config.maxTurns }),
    });
    this.runner = new AgentRunner({
      toolExecutor,
      config: new RunnerConfig({ persistState: false, defaultMaxTurns: this.config.maxTurns }),
      ...runnerOptions,
    });
    this.runner.registerAgent(this.agent);
    this.initialized = true;
    logger.info("✓ IncidentAgent ready — model=%s", this.config.model);
  }

  private async ready(): Promise<[BaseAgent, AgentRunner]> {
    if (!this.initialized) await this.initialize();
    return [this.agent as BaseAgent, this.runner as AgentRunner];
  }

  /** One run through the executor path, with the glassbox. */
  async chat(message: string, userId = "u1"): Promise<ChatResult> {
    const [agent, runner] = await this.ready();
    const hashesBefore = headroomRunBegin();
    const resp = await runner.run(agent, message, { userId });
    const [toolsCalled, retrieves] = extractCalls(resp.messages);
    return {
      response: resp.content || "",
      tools_called: toolsCalled,
      retrieve_calls: retrieves,
      headroom: headroomGlassbox(hashesBefore),
    };
  }

  /**
   * Streaming twin of chat(): live token/tool events and a final 'done' event with the same
   * glassbox. continuum_headroom_retrieve is intercepted BEFORE the runner emits TOOL_CALL_START,
   * so retrieve calls never show up as tool events; they surface via the issued-hash delta.
   */
  async *chatStream(message: string, userId = "u1"): AsyncGenerator<Dict> {
    const [agent, runner] = await this.ready();
    const hashesBefore = headroomRunBegin();
    let content = "";
    const toolsCalled: string[] = [];
    for await (const ev of runner.runStream(agent, message, { userId })) {
      if (ev.type === EventType.CONTENT_DELTA) {
        const delta = String(ev.data.content ?? "");
        content += delta;
        yield { type: "token", text: delta };
      } else if (ev.type === EventType.CONTENT_COMPLETE) {
        content = String(ev.data.content ?? "") || content;
        yield { type: "message", text: content };
      } else if (ev.type === EventType.TOOL_CALL_START) {
        const name = String(ev.data.tool_name ?? "");
        if (name) {
          toolsCalled.push(name);
          yield { type: "tool", name };
        }
      }
    }
    yield {
      type: "done",
      response: content,
      tools_called: toolsCalled,
      retrieve_calls: [], // not observable as stream events (see above)
      headroom: headroomGlassbox(hashesBefore),
    };
  }

  /**
   * Scenario 10: feed the payload through the NATIVE RAG slot (agent.config.ragContext, appended
   * as a '--- PROVIDED CONTEXT ---' system message) instead of a tool. Headroom skips system
   * messages, so the bytes SearchCompressor crushes ~98% as a tool result (scenario 3) pass
   * through UNCOMPRESSED here. ragContext is restored in a finally, so it never leaks.
   */
  async chatWithRagContext(
    message: string,
    ragContext: string,
    userId = "u1",
  ): Promise<ChatResult> {
    const [agent, runner] = await this.ready();
    const hashesBefore = headroomRunBegin();
    const prev = agent.config.ragContext;
    agent.config.ragContext = ragContext;
    let resp: Awaited<ReturnType<AgentRunner["run"]>>;
    try {
      resp = await runner.run(agent, message, { userId });
    } finally {
      agent.config.ragContext = prev;
    }
    const [toolsCalled, retrieves] = extractCalls(resp.messages);
    return {
      response: resp.content || "",
      tools_called: toolsCalled,
      retrieve_calls: retrieves,
      headroom: headroomGlassbox(hashesBefore),
    };
  }

  /**
   * Scenario 5 (fail-open): repoint the SDK at `apiBase` (null → the real sidecar). Rebuilds the
   * process-global compressor, so previously issued CCR hashes are forgotten.
   */
  pointSidecar(apiBase: string | null): string {
    settings.headroomApiBase = apiBase || SIDECAR_BASE;
    resetHeadroomCompressor();
    return settings.headroomApiBase;
  }

  /** Scenario 6 (anti-forgery): a hash the compressor never issued, rejected without the sidecar. */
  forgeRetrieve(hashValue: string = "f".repeat(24)): Promise<string> {
    return getHeadroomCompressor().resolveRetrieve(hashValue);
  }

  async close(): Promise<void> {
    try {
      await this.mcpServer?.cleanup();
    } catch {}
    await this.lifecycle?.shutdown();
  }
}
