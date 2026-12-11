// Ported from playground/data-label-clinic/agent.py: the clinic intake agent, which wires the
// data-label enforcement end to end.
//
//   policyStore: buildPolicyStore()   the PHI deny rules on a fail-closed base.
//   config.toolDataLabels             both lookup_patient tools declared PHI (namespaced names).
//   memory write gate                 `deny phi -> memory:write:*`: a PHI run never persists.
//
// chat() makes the model-routing gate observable: every turn starts on the cloud model; once a PHI
// tool taints the run, the next cloud turn is denied (ModelAccessDeniedError) and the turn re-runs
// on the on-prem model. It returns a glassbox dict (taint, model used, gate events) for the web UI.
import { AsyncLocalStorage } from "node:async_hooks";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentMemoryScope,
  type AgentResponse,
  AgentRunner,
  BaseAgent,
  generateRunId,
  MemoryReviewRequiredError,
  RunContext,
  RunnerConfig,
} from "@shyftlabs/continuum-agent";
import {
  getLogger,
  Handler,
  type LogRecord,
  ModelAccessDeniedError,
  pyRepr,
  pyStr,
  pyStrip,
} from "@shyftlabs/continuum-core";
import { MemoryAccessDeniedError } from "@shyftlabs/continuum-memory";
import { type Container, getContainer, getLifecycleManager } from "@shyftlabs/continuum-runtime";
import {
  type MCPServer,
  MCPServerSse,
  MCPServerStdio,
  MCPServerStreamableHttp,
  ToolExecutor,
  ToolTrustConfig,
} from "@shyftlabs/continuum-tools";
import { type ChatStreamEvent, chatStream } from "./agent-stream.ts";
import {
  approvalTimeout,
  buildApprovalHandler,
  buildApprovalTools,
  buildPolicyStore,
  buildPreStoreFilter,
  buildSystemOneApprovalHandler,
  type ClinicConfig,
  defaultConfig,
  SYSTEM_ONE_APPROVAL_TOOLS,
  systemOneStatus,
} from "./config.ts";

const logger = getLogger("continuum.playground.data_label_clinic.agent");
type Dict = Record<string, unknown>;

// The System One approval handler logs each decision it makes. While a turn runs with the toggle
// on, those lines are collected for the gate panel; the async context keeps another request's
// lines out of this turn (Python's ContextVar).
export const s1Capture: AsyncLocalStorage<string[]> = new AsyncLocalStorage<string[]>();
const S1_DECISION_WORDS = ["auto-approved by", "escalated", "System One approval check failed"];

class CaptureSystemOne extends Handler {
  emit(record: LogRecord): void {
    s1Capture.getStore()?.push(record.getMessage());
  }
}
const s1Logger = getLogger("continuum.agent.system_one_approval");
if (!s1Logger.handlers.some((h) => h instanceof CaptureSystemOne)) {
  s1Logger.addHandler(new CaptureSystemOne("INFO"));
}

/**
 * Tool-catalogue trust settings, one fresh instance per MCP server. `strict` drops a drifted or
 * unreviewed tool instead of reporting it; it raises BOTH knobs, or the attacker's new tool would
 * still load. Non-strict is "warn" (not the SDK's "block") so a fresh clone starts.
 */
export function buildTrustConfig({ strict = false }: { strict?: boolean } = {}): ToolTrustConfig {
  return new ToolTrustConfig({
    pinPath: defaultConfig.toolPinPath,
    onUnreviewed: strict ? "block" : "warn",
    onDrift: strict ? "block" : "warn",
  });
}

/** Where a server lives, whatever kind it is: a URL, a command line, or "(in-process)". */
export function serverAddress(server: MCPServer): string {
  const params = (server as { params?: { url?: string; command?: string; args?: string[] } })
    .params;
  if (params?.url !== undefined) return params.url;
  if (params?.command === undefined) return "(in-process)";
  return [params.command, ...(params.args ?? [])].join(" ");
}

/**
 * The two MCP servers, configured once and shared by ClinicAgent and review.ts, so a review covers
 * the server the agent actually runs. CLINIC_PIN_GATE=1 upgrades both trust knobs to "drop it".
 */
export function buildMcpServers({ config }: { config?: ClinicConfig | null } = {}): MCPServer[] {
  const cfg = config ?? defaultConfig;
  const strict = process.env.CLINIC_PIN_GATE === "1";
  const options = (name: string) => ({
    clientSessionTimeoutSeconds: cfg.mcpTimeout,
    // Explicit name: the <server>__<tool> prefix, the policy resources and the pin-file key.
    name,
    trustConfig: buildTrustConfig({ strict }),
  });
  let pharmacy: MCPServer;
  if (cfg.pharmacyTransport === "stdio") {
    // No headers: a bearer token guards a network boundary, and a subprocess has none.
    pharmacy = new MCPServerStdio(cfg.pharmacyStdioParams, options("pharmacy"));
  } else {
    const params = {
      url: cfg.pharmacyUrl,
      headers: { Authorization: `Bearer ${cfg.pharmacyToken}` },
    };
    pharmacy =
      cfg.pharmacyTransport === "sse"
        ? new MCPServerSse(params, options("pharmacy"))
        : new MCPServerStreamableHttp(params, options("pharmacy"));
  }
  return [
    new MCPServerStreamableHttp(
      { url: cfg.mcpUrl },
      {
        clientSessionTimeoutSeconds: cfg.mcpTimeout,
        name: "clinic",
        trustConfig: buildTrustConfig({ strict }),
      },
    ),
    pharmacy,
  ];
}

/** The glassbox payload of one turn. */
export interface ChatResult {
  response: string;
  taint: string[];
  model_used: string | null;
  gate_events: string[];
  tools_called: string[];
  review_required?: boolean;
  failed?: boolean;
}

/** Read a field from a message that may be a plain object or a class instance. */
export const mfield = (m: unknown, key: string): unknown =>
  m !== null && typeof m === "object" ? (m as Dict)[key] : undefined;

/** Python `s.strip()[:n]`, counted in code points. */
export const head = (s: string, n: number): string => [...pyStrip(s)].slice(0, n).join("");

export const MEMORY_BLOCKED =
  "🛡️ MEMORY — write blocked: sensitive run not persisted to long-term memory";
export const SSN_MASKED =
  "🧹 OUTPUT SCANNER — SSN masked in the visible answer (pattern-based PII redaction)";

/** The reroute gate event, with Python's `str(None)` for a missing policy name. */
export const rerouteEvent = (cloud: string, e: ModelAccessDeniedError): string =>
  `🛡️ MODEL ROUTING — cloud '${cloud}' DENIED for PHI (policy '${pyStr(e.context.policy_name ?? null)}'). Re-routing to on-prem.`;

export class ClinicAgent {
  config: ClinicConfig;
  _container: Container | null = null;
  _lifecycle: { initialize(): Promise<unknown>; shutdown(): Promise<void> } | null = null;
  _mcpServers: MCPServer[] = [];
  _toolExecutor: ToolExecutor | null = null;
  _agent!: BaseAgent;
  _runner!: AgentRunner;
  _tools: Array<{ function: { name: string } }> = [];
  _policyStore = buildPolicyStore();
  _initialized = false;
  _systemOneHandler: unknown = null;
  _approvalOff: [Set<string>, unknown] | undefined;

  constructor(config: ClinicConfig | null = null) {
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
    this._runner.registerAgent(this._agent);
    this._initialized = true;
    logger.info(
      "✓ ClinicAgent ready — cloud=%s onprem=%s",
      this.config.cloudModel,
      this.config.onpremModel,
    );
  }

  /**
   * Connect both MCP servers and build one registry over the pair. They collide on
   * `lookup_patient`, so namespacing (the default) prefixes each tool with its server's name.
   */
  async _connectMcp(): Promise<void> {
    this._mcpServers = buildMcpServers({ config: this.config });
    for (const server of this._mcpServers) {
      logger.info("Connecting to MCP server '%s': %s", server.name, serverAddress(server));
      await server.connect();
    }
    // null per server = expose all of that server's tools.
    this._toolExecutor = new ToolExecutor({
      toolRegistry: new Map(this._mcpServers.map((s) => [s, null])),
    });
    await this._toolExecutor.initialize();
    this._tools = this._toolExecutor.getToolDefinitions() as unknown as typeof this._tools;
    const names = this._tools.map((t) => t.function.name);
    logger.info("✓ Discovered %s tools: %s", this._tools.length, names.join(", "));
  }

  _createAgent(): void {
    const memoryClient = this._container?.memoryClient ?? null;
    const memoryEnabled = this.config.enableMemory && memoryClient?.isEnabled === true;
    this._agent = new BaseAgent({
      name: this.config.agentName,
      instructions: this.config.systemInstructions,
      model: this.config.cloudModel, // start on cloud; the gate forces on-prem for PHI
      temperature: this.config.temperature,
      tools: this._tools as never,
      toolExecutor: this._toolExecutor,
      policyStore: this._policyStore, // the gates read this
      memoryConfig: new AgentMemoryConfig({
        searchMemories: memoryEnabled,
        storeMemories: memoryEnabled,
        searchScope: AgentMemoryScope.USER,
        storeScope: AgentMemoryScope.USER,
        scopeDataLabels: this.config.scopeDataLabels,
        // What a recalled row carrying provenance does (F6): fence, drop or block.
        onLabeledRecall: this.config.recallAction as "fence" | "drop" | "block",
        preStoreFilter: buildPreStoreFilter(),
      }),
      config: new AgentConfig({
        maxTurns: this.config.maxTurns,
        toolDataLabels: this.config.toolDataLabels,
        logToSession: this.config.enableSession,
        outputScanners: this.config.outputScanners,
        // Human-in-the-loop (F7): both fields from config so they cannot drift apart.
        toolApproval: buildApprovalTools(),
        approvalHandler: buildApprovalHandler(),
        approvalTimeout: approvalTimeout(),
      }),
    });
    // Built once, used by turns that switch the header toggle on; null without a backend.
    this._systemOneHandler = null;
    if (systemOneStatus().ready) {
      try {
        this._systemOneHandler = buildSystemOneApprovalHandler();
      } catch (e) {
        logger.warning("System One approval unavailable: %s", pyStr(e));
      }
    }
  }

  /** A deterministic session id per (user, conversation); null when sessions are disabled. */
  async _ensureSession(userId: string, conversationId: string): Promise<string | null> {
    const sc = this._container?.sessionClient ?? null;
    if (!sc?.isEnabled) return null;
    try {
      return await sc.getOrCreateSession(null, userId, conversationId);
    } catch (e) {
      logger.warning("session init failed: %s", pyStr(e));
      return null;
    }
  }

  /** Run once on `model` with a RunContext we own (so data labels can be read back). */
  async _runOnce(
    message: string,
    model: string,
    userId: string,
    conversationId: string,
    sessionId: string | null,
  ): Promise<[AgentResponse, RunContext]> {
    this._agent.model = model;
    // sessionId MUST be on the context itself: a passed context wins over the run option.
    const ctx = new RunContext({ runId: generateRunId(), userId, conversationId, sessionId });
    const resp = await this._runner.run(this._agent, message, { context: ctx, sessionId, userId });
    return [resp, ctx];
  }

  /** Attach or detach the output scanner on the live agent (read at the start of each run). */
  _applyScanner(on: boolean): void {
    this._agent.config.outputScanners = on ? this.config.outputScanners : [];
  }

  /**
   * Route gated tool calls through System One for this turn, or restore exactly what
   * CLINIC_APPROVAL set. Mutates the live agent (not safe for concurrent turns; a one-user demo).
   */
  _applySystemOne(on: boolean): void {
    const cfg = this._agent.config as unknown as {
      toolApproval: Set<string>;
      approvalHandler: unknown;
    };
    this._approvalOff ??= [cfg.toolApproval, cfg.approvalHandler];
    if (on) {
      if (this._systemOneHandler === null) {
        throw new Error("System One approval is not configured (SYSTEM_ONE_BACKEND)");
      }
      cfg.toolApproval = new Set([...(this._approvalOff[0] ?? []), ...SYSTEM_ONE_APPROVAL_TOOLS]);
      cfg.approvalHandler = this._systemOneHandler;
    } else {
      [cfg.toolApproval, cfg.approvalHandler] = this._approvalOff;
    }
  }

  /** The gate-panel lines for this turn's System One decisions. */
  _systemOneEvents(lines: string[]): string[] {
    const events: string[] = [];
    if (systemOneStatus().disabled) {
      events.push("🤖 SYSTEM ONE — SYSTEM_ONE_DISABLED is set: a person decides every gated call");
    }
    for (const line of lines) {
      if (S1_DECISION_WORDS.some((w) => line.includes(w))) events.push(`🤖 SYSTEM ONE — ${line}`);
    }
    return events;
  }

  /** Run the turn, surfacing every gate decision for the glassbox UI. */
  async chat(
    message: string,
    userId: string,
    conversationId: string,
    scannerOn = true,
    systemOneOn = false,
  ): Promise<ChatResult> {
    if (!this._initialized) await this.initialize();
    const gateEvents: string[] = [];
    let modelUsed = this.config.cloudModel;
    const sessionId = await this._ensureSession(userId, conversationId);
    this._applyScanner(scannerOn);
    const s1Lines: string[] = [];
    const capture = <T>(fn: () => Promise<T>): Promise<T> =>
      systemOneOn ? s1Capture.run(s1Lines, fn) : fn();
    this._applySystemOne(systemOneOn);

    let resp: AgentResponse;
    let ctx: RunContext;
    try {
      [resp, ctx] = await capture(() =>
        this._runOnce(message, this.config.cloudModel, userId, conversationId, sessionId),
      );
    } catch (e) {
      if (e instanceof MemoryReviewRequiredError) {
        // on_labeled_recall="block": reported WITH the row ids so a reviewer can act on them.
        const ids = e.memoryIds.map((i) => i.slice(0, 8)).join(", ");
        return {
          response: `Turn stopped: ${e.memoryIds.length} recalled memory row(s) carry unreviewed provenance ${pyRepr(e.labels)}. Approve or delete them in the LONG-TERM MEMORY panel, then ask again.`,
          review_required: true,
          taint: [],
          model_used: null,
          gate_events: [
            `🛡️ MEMORY RECALL — turn refused: ${e.memoryIds.length} row(s) labelled ${pyRepr(e.labels)} awaiting review (ids: ${ids}). CLINIC_RECALL='block'.`,
          ],
          tools_called: [],
        };
      }
      if (!(e instanceof ModelAccessDeniedError)) throw e;
      // The PHI taint tripped the cloud-model deny mid-run: re-run on the on-prem model.
      gateEvents.push(rerouteEvent(this.config.cloudModel, e));
      modelUsed = this.config.onpremModel;
      [resp, ctx] = await capture(() =>
        this._runOnce(message, this.config.onpremModel, userId, conversationId, sessionId),
      );
    } finally {
      this._agent.model = this.config.cloudModel; // reset for the next request
      this._applyScanner(true);
      this._applySystemOne(false);
    }

    const taint = [...ctx.dataLabels].sort();
    // A denied tool comes back as a "POLICY DENIED" tool message; scan the full conversation.
    const toolsCalled: string[] = [];
    for (const m of (resp as { messages?: unknown[] }).messages ?? []) {
      const content = String(mfield(m, "content") || "");
      if (mfield(m, "role") === "tool") {
        if (content.includes("POLICY DENIED")) {
          gateEvents.push(`🛡️ TOOL — blocked: ${head(content, 200)}`);
        } else if (content.includes("APPROVAL PENDING")) {
          // Deferred, not refused: "nobody has answered yet" is resumable.
          gateEvents.push(`⏳ TOOL — awaiting approval: ${head(content, 200)}`);
        } else if (content.includes("APPROVAL DENIED")) {
          // A person said no, or nobody answered inside the timeout.
          gateEvents.push(`⏸ TOOL — not approved: ${head(content, 200)}`);
        }
      }
      for (const tc of (mfield(m, "tool_calls") as unknown[] | null) || []) {
        const name = mfield(mfield(tc, "function"), "name");
        if (name) toolsCalled.push(String(name));
      }
    }
    if (systemOneOn) gateEvents.push(...this._systemOneEvents(s1Lines));
    if (taint.length && modelUsed !== this.config.onpremModel) {
      gateEvents.push(`ℹ️ run tainted ${pyRepr(taint)} but completed on ${modelUsed}`);
    }
    // Long-term memory gate (UI signal only): mirrors the SDK auto-store's gated decision.
    if (taint.length && this.memoryClient() !== null) {
      const decision = this._policyStore.check(
        [this.config.agentName, ...taint],
        `memory:${userId}`,
      );
      if (!decision.allowed) gateEvents.push(MEMORY_BLOCKED);
    }
    if ((resp.content || "").includes("[SSN REDACTED]")) gateEvents.push(SSN_MASKED);
    return {
      response: resp.content || "",
      taint,
      model_used: modelUsed,
      gate_events: gateEvents,
      tools_called: toolsCalled,
    };
  }

  /** Streaming twin of chat(): the SAME enforcement, observed live (see agent-stream.ts). */
  chatStream(
    message: string,
    userId: string,
    conversationId: string,
    scannerOn = true,
    systemOneOn = false,
  ): AsyncGenerator<ChatStreamEvent> {
    return chatStream(this, message, userId, conversationId, scannerOn, systemOneOn);
  }

  /** The enabled long-term memory client, or null (needs a vector store). */
  memoryClient(): Container["memoryClient"] {
    const client = this._container?.memoryClient ?? null;
    return client?.isEnabled ? client : null;
  }

  /**
   * Demonstrate the MEMORY-WRITE gate: persist `text` to the USER scope carrying `labels`. With PHI
   * `phi-never-persisted` denies it. `infer: false` stores verbatim, which is what makes the
   * hidden-character strip observable (BM10).
   */
  async attemptMemoryWrite(text: string, labels: string[], userId = "u1"): Promise<Dict> {
    const client = this.memoryClient();
    if (client === null) {
      return {
        ok: false,
        skipped: true,
        reason: "memory not enabled (start Milvus + MEMORY_ENABLED=true)",
      };
    }
    try {
      await client.add(text, {
        userId,
        policyStore: this._policyStore,
        subject: this.config.agentName,
        dataLabels: new Set(labels),
        infer: false,
      });
      return { ok: true, denied: false, stored: text };
    } catch (e) {
      if (!(e instanceof MemoryAccessDeniedError)) throw e;
      return { ok: true, denied: true, policy_name: e.context.policy_name ?? null };
    }
  }

  async close(): Promise<void> {
    for (const server of this._mcpServers) {
      try {
        await server.cleanup();
      } catch {
        // Keep going: one server failing to close must not strand the other or the shutdown.
      }
    }
    await this._lifecycle?.shutdown();
  }

  get tools(): Array<{ function: { name: string } }> {
    return this._tools;
  }

  get policyStore(): ReturnType<typeof buildPolicyStore> {
    return this._policyStore;
  }
}
