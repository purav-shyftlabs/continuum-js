// Port of continuum/agent/services/memory_service.py: long-term memory recall with isolation
// modes, recall actions for labelled rows, and provenance tainting.
import {
  compareCodePoints,
  getLogger,
  isPlainObject,
  logContent,
  logId,
  logOpts,
  pyFixed,
  pyStr,
} from "@shyftlabs/continuum-core";
import { PROVENANCE_LABELS_KEY } from "@shyftlabs/continuum-memory";
import { observe } from "@shyftlabs/continuum-observability";
import type { BaseAgent } from "../base.js";
import { MemoryAccessDeniedError, MemoryReviewRequiredError } from "../exceptions.js";
import type { IMemoryService } from "../interfaces/service-interface.js";
import type { RunContext } from "../types/run-context.js";
import type { SessionServiceClient } from "./session-service.js";

const logger = getLogger("continuum.agent.services.memory_service");

type Dict = Record<string, unknown>;

/** A recalled memory row (a `MemoryEntry` or anything of that shape). */
export interface MemoryRow {
  id?: unknown;
  memory?: unknown;
  userId?: string | null;
  score?: number | null;
  metadata?: unknown;
  toDict(): Dict;
}

/** The memory client calls this service makes (a `MemoryClient` or anything of that shape). */
export interface MemoryServiceClient {
  config: { memory_isolation: string };
  search(
    query: string,
    options: {
      userId?: string | null;
      agentId?: string | null;
      conversationId?: string | null;
      limit?: number | null;
    },
  ): Promise<{ results: MemoryRow[]; totalResults?: number | null }>;
}

/** Options of {@link MemoryService}. */
export interface MemoryServiceOptions {
  memoryClient?: MemoryServiceClient | null;
  /** Session client, read for the session's `agent_id` in agent isolation mode. */
  sessionClient?: Pick<SessionServiceClient, "isEnabled" | "getSessionMetadata"> | null;
}

// Python sets `agent._warned_provenance_undeclared`; a WeakSet keeps user objects untouched.
let warnedUndeclared = new WeakSet<object>();

/** @internal Forget which agents were warned (tests only). */
export function __resetMemoryServiceWarningsForTests(): void {
  warnedUndeclared = new WeakSet();
}

/**
 * Provenance labels stamped on recalled rows. Tolerant by design: row metadata is third-party data,
 * so anything that is not a list of strings is skipped (a string or dict would taint with its
 * characters or keys).
 */
function rowProvenanceLabels(rows: readonly MemoryRow[]): Set<string> {
  const labels = new Set<string>();
  for (const row of rows) {
    const meta = row.metadata;
    const raw = isPlainObject(meta) ? meta[PROVENANCE_LABELS_KEY] : undefined;
    if (Array.isArray(raw)) for (const x of raw) if (typeof x === "string") labels.add(x);
  }
  return labels;
}

const sorted = (s: Set<string>): string[] => [...s].sort(compareCodePoints);
const nonEmpty = (v: unknown): boolean =>
  v instanceof Set ? v.size > 0 : isPlainObject(v) ? Object.keys(v).length > 0 : Boolean(v);

/** Service for memory integration: retrieves memories for agents (storage goes through sessions). */
export class MemoryService implements IMemoryService {
  private readonly _memoryClient: MemoryServiceClient | null;
  private readonly _sessionClient: MemoryServiceOptions["sessionClient"];

  constructor(options: MemoryServiceOptions = {}) {
    this._memoryClient = options.memoryClient ?? null;
    this._sessionClient = options.sessionClient ?? null;
  }

  /** The memory client, if any. */
  get memoryClient(): MemoryServiceClient | null {
    return this._memoryClient;
  }

  /**
   * Say once per agent that the memory-poisoning defences are configured off: memory is on but no
   * provenance is declared anywhere (tool labels, scope labels) and the run is untainted.
   */
  _warnIfProvenanceUndeclared(agent: BaseAgent, context: RunContext): void {
    if (warnedUndeclared.has(agent)) return;
    const memCfg = agent.memoryConfig ?? null;
    if (memCfg === null) return;
    if (!(memCfg.searchMemories || memCfg.storeMemories)) return;
    if (nonEmpty(context.dataLabels)) return;
    if (nonEmpty(memCfg.scopeDataLabels)) return;
    if (nonEmpty(agent.config?.toolDataLabels)) return;
    warnedUndeclared.add(agent);
    logger.warning(
      'Agent \'%s\' has long-term memory enabled but declares no data provenance, so the memory-poisoning defences are inactive: rows are written without provenance, recalled content is never fenced, and no tool call can be gated on where its data came from. A fact laundered out of an injected tool result will come back indistinguishable from one the user stated. Declare which tools return attacker-influenced data via AgentConfig.tool_data_labels (e.g. {"fetch_page": {"external"}}), and/or which memory scopes are sensitive via AgentMemoryConfig.scope_data_labels (e.g. {"user": {"pii"}}), then add a PolicyStore rule denying those labels the actions they must not reach.',
      agent.name ?? "?",
    );
  }

  /** Retrieve relevant memories for the agent (best effort: failures return `[]`). */
  async retrieveMemories(agent: BaseAgent, query: string, context: RunContext): Promise<Dict[]> {
    this._warnIfProvenanceUndeclared(agent, context);
    const client = this._memoryClient;
    if (!agent.memoryConfig.searchMemories || !client) {
      logger.debug(
        "💾 Skipping memory search: search_memories=%s, memory_client=%s",
        agent.memoryConfig.searchMemories,
        client ? "available" : "not available",
      );
      return [];
    }
    try {
      return await this.search(agent, query, context, client);
    } catch (e) {
      // A review demand that degrades to "no memories" is a human step silently skipped.
      if (e instanceof MemoryReviewRequiredError) throw e;
      if (e instanceof MemoryAccessDeniedError) {
        // The read gate working, not a fault: carry on without memory.
        logger.info(
          "🛡️ Long-term memory read blocked by policy '%s' (run carried restricted data labels)",
          e.context.policy_name ?? null,
        );
        return [];
      }
      logger.warning("❌ Failed to retrieve memories: %s", e, logOpts({ excInfo: e }));
      return [];
    }
  }

  private async agentIdFor(agent: BaseAgent, context: RunContext): Promise<string> {
    const sc = this._sessionClient;
    if (!(context.sessionId && sc?.isEnabled)) return agent.name;
    try {
      const meta = await sc.getSessionMetadata(context.sessionId);
      if (meta?.agentId) {
        logger.debug(
          "🔍 Using agent_id from session metadata: %s (session_id=%s)",
          logId(meta.agentId),
          logId(context.sessionId),
        );
        return meta.agentId;
      }
      logger.warning(
        "⚠️ Session %s exists but has no agent_id in metadata. Falling back to agent.name=%s. This may cause memory isolation issues.",
        logId(context.sessionId),
        agent.name,
      );
    } catch (e) {
      logger.debug("Could not get session metadata for agent_id: %s", e);
    }
    return agent.name;
  }

  private async search(
    agent: BaseAgent,
    query: string,
    context: RunContext,
    client: MemoryServiceClient,
  ): Promise<Dict[]> {
    const memCfg = agent.memoryConfig;
    const searchScope = memCfg.searchScope;
    const isolation = client.config.memory_isolation;
    const userId = isolation === "user" ? context.userId : null;
    let agentId: string | null = null;
    if (isolation === "agent") {
      agentId = await this.agentIdFor(agent, context);
      if (agentId !== agent.name) {
        logger.debug(
          "🔍 Agent isolation mode: Using agent_id=%s (agent.name=%s, may differ when switching agents)",
          logId(agentId),
          agent.name,
        );
      }
    }
    let conversationId: string | null = null;
    if (isolation === "conversation") {
      conversationId = context.conversationId;
      if (!conversationId) {
        logger.warning(
          "memory_isolation='conversation' but context.conversation_id is None — memory search will be unscoped. Pass conversation_id when calling runner.run().",
        );
      }
    }
    const ids = [
      userId ? logId(userId) : "none",
      agentId ? logId(agentId) : "none",
      conversationId ? logId(conversationId) : "none",
    ];
    logger.debug(
      "🔍 MEMORY SEARCH: query='%s', scope=%s, isolation=%s, user_id=%s, agent_id=%s, conversation_id=%s",
      logContent(query),
      searchScope,
      isolation,
      ...ids,
    );
    const memories = await client.search(query, {
      userId,
      agentId,
      conversationId,
      limit: memCfg.searchLimit,
    });
    logger.debug(
      "💾 MEMORY SEARCH RESULT: found %s memories (total_results=%s)",
      memories.results.length,
      "totalResults" in memories ? memories.totalResults : "N/A",
    );
    if (memories.results.length === 0) {
      logger.warning(
        "⚠️ NO MEMORIES FOUND for query='%s' (isolation=%s, user_id=%s, agent_id=%s, conversation_id=%s)",
        logContent(query),
        isolation,
        ...ids,
      );
      return [];
    }

    // What to do with rows carrying provenance (F6): "fence" keeps them (default), "drop" keeps
    // them out of the prompt, "block" also forces a person to review.
    const action = memCfg.onLabeledRecall ?? "fence";
    if (action !== "fence") {
      const labeled = memories.results.filter((m) => rowProvenanceLabels([m]).size > 0);
      if (labeled.length > 0) {
        if (action === "block") {
          throw new MemoryReviewRequiredError({
            memoryIds: labeled.map((m) => (m.id === undefined ? "" : pyStr(m.id))),
            labels: sorted(rowProvenanceLabels(labeled)),
          });
        }
        // drop: the rows never enter the prompt, so they must not taint the run either.
        const kept = memories.results.filter((m) => !labeled.includes(m));
        logger.info(
          "🚫 Dropped %d recalled memory row(s) carrying provenance %s (on_labeled_recall='drop')",
          labeled.length,
          sorted(rowProvenanceLabels(labeled)),
        );
        memories.results = kept;
        if (kept.length === 0) return [];
      }
    }

    const results = memories.results;
    context.retrievedMemories = results.map((m) => m.toDict());
    // Read = taint: a scope declared sensitive taints the run, and so does each row's provenance.
    const scopeLabels = memCfg.scopeDataLabels[searchScope];
    if (scopeLabels && nonEmpty(scopeLabels)) context.taint(...scopeLabels);
    context.taint(...rowProvenanceLabels(results));

    logger.debug(
      "💾 Memory search: scope=%s, isolation=%s, user_id=%s, agent_id=%s, conversation_id=%s, found=%s memories",
      searchScope,
      isolation,
      context.userId ? logId(context.userId) : "none",
      agentId ? logId(agentId) : "N/A",
      ids[2],
      results.length,
    );
    results.forEach((m, i) => {
      const meta = isPlainObject(m.metadata) ? m.metadata : {};
      const memoryUserId = m.userId || (meta._user_id as string | undefined) || "unknown";
      const score = m.score != null ? pyFixed(m.score, 3) : "N/A";
      logger.info(
        "📝 Memory #%s: '%s' (score=%s, user_id=%s)",
        i + 1,
        logContent(m.memory),
        score,
        memoryUserId !== "unknown" ? logId(memoryUserId) : "unknown",
      );
    });
    return context.retrievedMemories;
  }

  /**
   * Store memories from conversation: a no-op kept for interface compatibility, since
   * `SessionService.saveMessages` does the storing. Still reports undeclared provenance, because a
   * store-only agent's writes have the same gap.
   */
  async storeMemories(agent: BaseAgent, _messages: Dict[], context: RunContext): Promise<void> {
    this._warnIfProvenanceUndeclared(agent, context);
    logger.debug("Memory storage is handled by session service during message save");
  }
}

MemoryService.prototype.retrieveMemories = observe({
  name: "retrieve_memories",
  captureOutput: true,
  argNames: ["agent", "query", "context"],
})(MemoryService.prototype.retrieveMemories);
MemoryService.prototype.storeMemories = observe({
  name: "store_memories",
  captureOutput: false,
  argNames: ["agent", "messages", "context"],
})(MemoryService.prototype.storeMemories);
