// Port of continuum/agent/services/session_service.py: session history, message persistence
// (with the short-term data-label gate) and tool context state.
import { compareCodePoints, getLogger, isPlainObject, logId } from "@shyftlabs/continuum-core";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import { observe } from "@shyftlabs/continuum-observability";
import {
  type SessionClientLike,
  type SessionMetadata,
  SessionNotFoundError,
  SessionOwnershipError,
} from "@shyftlabs/continuum-session";
import { ToolContextState } from "@shyftlabs/continuum-tools";
import type { BaseAgent } from "../base.js";
import type { ISessionService, SaveMessagesBaseOptions } from "../interfaces/service-interface.js";
import { messageToDict } from "../utils/message-utils.js";

const logger = getLogger("continuum.agent.services.session_service");

type Dict = Record<string, unknown>;

/** The session client calls this service makes. */
export type SessionServiceClient = Pick<
  SessionClientLike,
  | "isEnabled"
  | "addMessage"
  | "getConversationHistory"
  | "getSessionMetadata"
  | "updateSessionMetadata"
>;

/** Options of {@link SessionService}. */
export interface SessionServiceOptions {
  sessionClient?: SessionServiceClient | null;
}

/** Optional arguments of {@link SessionService.saveMessages}. */
export interface SaveMessagesOptions extends SaveMessagesBaseOptions {
  /** A forked (what-if) run never writes long-term memory. */
  disableMemory?: boolean;
  /** The run's taint at completion, checked against the agent's policy for `session`. */
  dataLabels?: ReadonlySet<string> | null;
}

/** The placeholder persisted instead of an answer the `session` gate denies (replayed into prompts). */
const REDACTED =
  "[Response omitted: it contained sensitive information and " +
  "was not retained in this conversation.]";

/** Service for session integration: saves messages, loads history, manages tool context state. */
export class SessionService implements ISessionService {
  private readonly _sessionClient: SessionServiceClient | null;

  constructor(options: SessionServiceOptions = {}) {
    this._sessionClient = options.sessionClient ?? null;
  }

  /** The session client, if any. */
  get sessionClient(): SessionServiceClient | null {
    return this._sessionClient;
  }

  private get enabledClient(): SessionServiceClient | null {
    return this._sessionClient?.isEnabled ? this._sessionClient : null;
  }

  /**
   * The placeholder when the agent's policy denies the run's data labels for the `session`
   * (short-term memory) resource; else `null`. Open default: no labels, no policy, or no matching
   * deny means no redaction.
   */
  static _sessionRedactionPlaceholder(
    agent: BaseAgent,
    dataLabels: ReadonlySet<string> | null | undefined,
  ): string | null {
    if (!dataLabels || dataLabels.size === 0) return null;
    const policyStore = agent.policyStore ?? null;
    if (policyStore === null) return null;
    const labels = [...dataLabels].sort(compareCodePoints);
    const decision = policyStore.check([agent.name, ...labels], "session");
    if (decision.allowed) return null;
    // The model re-reads the placeholder as its own prior turn: no jargon, no policy name.
    logger.debug(
      "short-term gate: redacted assistant answer (policy=%s, labels=%s)",
      decision.policyName ?? null,
      labels,
    );
    return REDACTED;
  }

  /**
   * Save new messages to session after run completion. Saves user messages and final assistant
   * messages; skips system messages, assistant messages with tool_calls and tool results.
   *
   * Short-term data-label gate: if the agent's policy denies the run's `dataLabels` for the
   * `session` resource, the assistant answer is persisted as a fixed placeholder and its long-term
   * memory write is suppressed. The user-facing response is untouched.
   */
  async saveMessages(
    agent: BaseAgent,
    messages: Dict[],
    userMessageIndex: number,
    sessionId: string,
    options: SaveMessagesOptions = {},
  ): Promise<void> {
    const client = this.enabledClient;
    if (client === null) return;
    const { toolExecutionSummary = null, runId = null, disableMemory = false } = options;
    try {
      const placeholder = SessionService._sessionRedactionPlaceholder(agent, options.dataLabels);
      let saved = 0;
      let skipped = 0;
      for (const msg of messages.slice(userMessageIndex)) {
        if (!isPlainObject(msg)) continue;
        const role = msg.role;
        const content = msg.content;
        if (role === "system") {
          skipped += 1;
          continue;
        }
        if (role === "tool") {
          skipped += 1;
          logger.debug("Skipping tool message (tool_call_id compatibility)");
          continue;
        }
        if (role === "assistant" && truthy(msg.tool_calls)) {
          skipped += 1;
          logger.debug("Skipping intermediate assistant message with tool_calls");
          continue;
        }
        if (!content && role !== "assistant") {
          skipped += 1;
          continue;
        }
        const redacted = placeholder !== null && role === "assistant" && Boolean(content);
        const message = ChatMessage.parse({ role, content: redacted ? placeholder : content });

        const metadata: Dict = {};
        if (role === "assistant" && content && toolExecutionSummary) {
          metadata.tool_execution_summary = toolExecutionSummary;
        }
        // parity: the filter id is the session id when there is one (not the run id).
        const filterId = sessionId || runId;
        if (filterId) {
          metadata.run_id = filterId;
          if (sessionId) metadata.session_id = sessionId;
        }
        const memCfg = agent.memoryConfig ?? null;
        const storeInMemory = Boolean(
          content && !disableMemory && !redacted && memCfg?.storeMemories,
        );
        await client.addMessage(sessionId, message, {
          agentId: agent.name,
          storeInMemory,
          metadata,
          extractionPrompt: memCfg?.extractionPrompt ?? null,
          preStoreFilter: memCfg?.preStoreFilter ?? null,
          onStored: memCfg?.onStored ?? null,
        });
        saved += 1;
      }
      logger.debug(
        "Session %s: saved %s messages, skipped %s (tool-related/system)",
        logId(sessionId),
        saved,
        skipped,
      );
    } catch (e) {
      // An ownership refusal is not an infrastructure failure: swallowed, it looks like success.
      if (e instanceof SessionOwnershipError) throw e;
      if (e instanceof SessionNotFoundError) {
        logger.warning(
          "Messages and memory NOT persisted: session %r does not exist (it was never created via get_or_create_session). The runner does not create sessions — create it first and pass the returned id into run().",
          logId(sessionId),
        );
      } else {
        logger.warning("Failed to save messages to session: %s", e);
      }
    }
  }

  /**
   * Load tool context state (variables captured by earlier tool calls) from session metadata.
   * Reuses `sessionMetadata` when the caller already fetched it. Empty state when not found.
   */
  async loadToolContextState(
    sessionId: string,
    _traceId: string | null = null,
    sessionMetadata: SessionMetadata | null = null,
  ): Promise<ToolContextState> {
    const client = this.enabledClient;
    if (client === null) return new ToolContextState();
    try {
      const metadata = sessionMetadata ?? (await client.getSessionMetadata(sessionId));
      const saved = metadata?.custom.tool_context;
      if (truthy(saved)) {
        const state = ToolContextState.fromDict(
          saved as Parameters<typeof ToolContextState.fromDict>[0],
        );
        logger.debug(
          "Loaded tool context state from session: %s namespaces",
          state.getAllNamespaces().length,
        );
        return state;
      }
      return new ToolContextState();
    } catch (e) {
      if (e instanceof SessionOwnershipError) throw e;
      logger.warning("Failed to load tool context state: %s", e);
      return new ToolContextState();
    }
  }

  /** Save tool context state to session metadata (skipped when empty). */
  async saveToolContextState(
    sessionId: string,
    contextState: ToolContextState,
    _traceId: string | null = null,
  ): Promise<void> {
    const client = this.enabledClient;
    if (client === null || contextState.isEmpty()) return;
    try {
      const metadata = await client.getSessionMetadata(sessionId);
      if (!metadata) {
        logger.warning("Session metadata not found for %s", logId(sessionId));
        return;
      }
      metadata.custom.tool_context = contextState.toDict();
      await client.updateSessionMetadata(sessionId, metadata);
      logger.debug(
        "Saved tool context state to session: %s namespaces",
        contextState.getAllNamespaces().length,
      );
    } catch (e) {
      if (e instanceof SessionOwnershipError) throw e;
      logger.warning("Failed to save tool context state: %s", e);
    }
  }

  /** Conversation history; `limit` counts complete turns (request+response pairs). */
  async getConversationHistory(sessionId: string, limit = 20): Promise<Dict[]> {
    const client = this.enabledClient;
    if (client === null) return [];
    try {
      const history = await client.getConversationHistory(sessionId, limit);
      // The client returns ChatMessages; Python converts each with ChatMessage.to_dict().
      return history.map((m) => (isPlainObject(m) ? ChatMessage.toDict(m) : messageToDict(m)));
    } catch (e) {
      if (e instanceof SessionOwnershipError) throw e;
      logger.warning("Failed to load session history: %s", e);
      return [];
    }
  }
}

/** Python truthiness of a message field (empty list/dict/string are false). */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

// argNames/kwNames: Python's parameter names, so the span input is keyed like Python's.
SessionService.prototype.saveMessages = observe({
  name: "save_messages",
  captureOutput: false,
  argNames: ["agent", "messages", "user_message_index", "session_id"],
  kwNames: ["trace_id", "tool_execution_summary", "run_id", "disable_memory", "data_labels"],
  defaults: { disable_memory: false },
})(SessionService.prototype.saveMessages);
