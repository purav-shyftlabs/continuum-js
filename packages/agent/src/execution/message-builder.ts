// Port of continuum/agent/execution/message_builder.py: prompt assembly. Block order: system
// prompt, ReAct scaffold, tool context, retrieved memory, pipeline context, session history, RAG
// context, then the (sanitized, scanned) user input; then context compression and tool attention.
import {
  detectInjectionPatterns,
  getLogger,
  InputBlockedError,
  isPlainObject,
  logContent,
  logId,
  logOpts,
  pyFixed,
  pyStr,
  sanitizeUserInput,
} from "@shyftlabs/continuum-core";
import {
  ContextManagementConfig,
  contentText,
  getProgressiveContextManager,
} from "@shyftlabs/continuum-llm";
import { observe } from "@shyftlabs/continuum-observability";
import { SessionNotFoundError } from "@shyftlabs/continuum-session";
import type { ToolContextState, ToolExecutor } from "@shyftlabs/continuum-tools";
import { applyToolAttention, type ToolAttentionAgent } from "@shyftlabs/continuum-tools/attention";
import type { BaseAgent } from "../base.js";
import { MemoryReviewRequiredError } from "../exceptions.js";
import type { IMessageBuilder } from "../interfaces/handler-interface.js";
import type { IMemoryService, ISessionService } from "../interfaces/service-interface.js";
import type { RunContext } from "../types/run-context.js";
import { messageToDict, runInputText } from "../utils/message-utils.js";
import { scannerFailureReason } from "../utils/validation-utils.js";
import { formatMessages, formatTools, pyTruthy } from "./format.js";
import { buildReactTemplate, CACHE_BREAKPOINT_KEY, renderMemoryContext } from "./prompt-blocks.js";

export { CACHE_BREAKPOINT_KEY, MEMORY_HEADER, renderMemoryContext } from "./prompt-blocks.js";

const logger = getLogger("continuum.agent.execution.message_builder");

type Dict = Record<string, unknown>;

const SESSION_EXISTS =
  "IMPORTANT: A session already exists. Do NOT call create_session again. " +
  "Use the existing session_id for all tool calls that require it.";

/** Constructor options of {@link MessageBuilder}. */
export interface MessageBuilderOptions {
  /** Memory service for retrieving memories. */
  memoryService?: Pick<IMemoryService, "retrieveMemories"> | null;
  /** Session service for loading history. */
  sessionService?: Pick<ISessionService, "getConversationHistory"> | null;
}

/**
 * Builder for preparing messages for agent execution: system prompt, tool context, memory,
 * session history, context compression.
 */
export class MessageBuilder implements IMessageBuilder {
  private readonly _memoryService: MessageBuilderOptions["memoryService"];
  private readonly _sessionService: MessageBuilderOptions["sessionService"];

  constructor(options: MessageBuilderOptions = {}) {
    this._memoryService = options.memoryService ?? null;
    this._sessionService = options.sessionService ?? null;
  }

  /**
   * Prepare messages for agent execution. `toolExecutor` is the executor that will run this
   * agent's tools: its servers' `injectIntoSystemPrompt` settings decide which tool-context
   * namespaces the model is shown. Returns `[messages, userMessageIndex]`.
   */
  async prepareMessages(
    agent: BaseAgent,
    input: string | Dict[] | unknown[],
    context: RunContext,
    toolContextState: ToolContextState | null = null,
    toolExecutor: ToolExecutor | null = null,
  ): Promise<[Dict[], number]> {
    let messages: Dict[] = [];
    const mc = agent.memoryConfig;
    if (mc) {
      logger.info(
        "🔍 AGENT MEMORY CONFIG: search_memories=%s, store_memories=%s, search_scope=%s, store_scope=%s, search_limit=%s",
        mc.searchMemories,
        mc.storeMemories,
        mc.searchScope,
        mc.storeScope,
        mc.searchLimit,
      );
    } else {
      logger.warning("⚠️ Agent has no memory_config!");
    }

    // Read twice, as in Python: each read re-runs the instruction modifiers.
    if (agent.systemPrompt) messages.push({ role: "system", content: agent.systemPrompt });

    if (agent.config?.reactMode) {
      messages.push({ role: "system", content: buildReactTemplate(agent) });
    }

    // Tool context only for an agent with regular tools to use it with (a handoff takes a
    // reason, never a session_id): the context can carry the user's id.
    if (toolContextState && !toolContextState.isEmpty() && agent.tools?.length) {
      this.injectToolContext(messages, toolContextState, toolExecutor);
    }

    // Retrieved memory is volatile (a similarity search on this input), so the cache breakpoint
    // goes before it.
    if (mc?.searchMemories && this._memoryService) {
      try {
        const query = runInputText(input, false);
        const memories = await this._memoryService.retrieveMemories(agent, query, context);
        if (memories.length > 0) {
          const memoryContent = renderMemoryContext(memories);
          if (memoryContent) setDefault(context.metadata, CACHE_BREAKPOINT_KEY, messages.length);
          logger.info("💾 Injecting %s memories into LLM context", memories.length);
          logger.debug("💾 Memory context content:\n%s", logContent(memoryContent));
          if (memoryContent) messages.push({ role: "system", content: memoryContent });
        }
      } catch (e) {
        // A review demand that degrades to "no memories" is the human step silently skipped.
        if (e instanceof MemoryReviewRequiredError) throw e;
        logger.warning("❌ Failed to retrieve memories: %s", e, logOpts({ excInfo: e }));
      }
    }

    // Pipeline context from sequential/supervised/planner workflows; also volatile.
    const pipelineCtx = pyTruthy(context.metadata) ? context.metadata.pipeline_context : null;
    if (pyTruthy(pipelineCtx)) {
      setDefault(context.metadata, CACHE_BREAKPOINT_KEY, messages.length);
      messages.push({ role: "system", content: pipelineCtx });
    }

    // Session history; skipped on handoff turns (the handoff messages already carry it).
    if (context.sessionId && this._sessionService && !context.isHandoff) {
      await this.loadHistory(agent, context.sessionId, messages);
    }

    // RAG context last, closest to the question.
    const ragContext = agent.config ? agent.config.ragContext : null;
    if (ragContext) {
      messages.push({
        role: "system",
        content:
          "--- PROVIDED CONTEXT (use for new factual/analytical questions; " +
          "for references to this conversation use the conversation history above) ---\n\n" +
          ragContext +
          "\n\n--- END CONTEXT ---",
      });
    }

    const shouldSanitize = !agent.config || agent.config.inputSanitization;
    const shouldDetect = agent.config?.injectionDetection;
    if (typeof input === "string") {
      if (shouldSanitize) input = sanitizeUserInput(input);
      if (shouldDetect) {
        const detected = detectInjectionPatterns(input);
        if (detected.length > 0) {
          logger.warning(
            "Potential prompt injection detected in input to agent '%s': %s",
            agent.name,
            detected,
          );
        }
      }
      if (agent.config?.inputScanners?.length) input = scanInput(agent, input);
    }

    // Where this turn's new messages begin (save_messages persists from here).
    let userMessageIndex = messages.length;
    if (typeof input === "string") {
      messages.push({ role: "user", content: input });
    } else if (Array.isArray(input)) {
      for (const item of input) {
        let msg = messageToDict(item);
        if (shouldSanitize && msg.role === "user" && pyTruthy(msg.content)) {
          msg = { ...msg, content: sanitizeContent(msg.content) };
        }
        // TS-only: the text parts of a user content-part list get the same detection and scanners
        // as string input (Python has no part lists, so its message-list path is unchanged).
        if (msg.role === "user" && Array.isArray(msg.content)) {
          msg = { ...msg, content: screenParts(agent, msg.content, Boolean(shouldDetect)) };
        }
        messages.push(msg);
      }
    }

    try {
      const cfg = agent.config?.contextManagement
        ? (agent.config.contextManagement as ContextManagementConfig)
        : new ContextManagementConfig();
      if (cfg.enabled) {
        const [compressed, result] = await getProgressiveContextManager(cfg).compressIfNeeded(
          messages,
          agent.model,
          cfg,
        );
        messages = compressed;
        if (result.wasCompressed) {
          logger.info(
            "Agent %s: Context compressed proactively - %s → %s tokens (%s ratio, strategy: %s)",
            agent.name,
            result.originalTokenCount,
            result.compressedTokenCount,
            `${pyFixed(result.compressionRatio * 100, 1)}%`,
            result.strategyUsed,
          );
          // Compression may shorten the list: find the user message scanning backward.
          userMessageIndex = messages.length - 1;
          while (userMessageIndex > 0 && messages[userMessageIndex]?.role !== "user") {
            userMessageIndex -= 1;
          }
        }
      }
    } catch (e) {
      logger.warning(
        "Context management failed for agent %s, continuing without compression: %s",
        agent.name,
        e,
      );
    }

    const attended = await applyToolAttention(
      agent as unknown as ToolAttentionAgent,
      messages,
      context,
    );
    const filteredTools: unknown[] = attended?.length ? attended : agent.getToolsForLlm();
    if (context.metadata !== null && context.metadata !== undefined) {
      context.metadata._filtered_tools = filteredTools;
    }

    logPrompt(agent, messages, context, filteredTools);
    return [messages, userMessageIndex];
  }

  private injectToolContext(
    messages: Dict[],
    state: ToolContextState,
    toolExecutor: ToolExecutor | null,
  ): void {
    try {
      const s = state as Partial<ToolContextState>;
      if (typeof s.toPromptContext !== "function" || typeof s.getAllNamespaces !== "function") {
        logger.warning(
          "Tool context state missing required methods (to_prompt_context, get_all_namespaces). Skipping injection.",
        );
        return;
      }
      const namespaces: unknown = state.getAllNamespaces();
      if (!(Array.isArray(namespaces) || namespaces instanceof Set)) {
        logger.warning(
          "Tool context state returned invalid namespaces type: %s. Skipping injection.",
          typeof namespaces,
        );
        return;
      }
      const hidden = toolExecutor ? toolExecutor.namespacesKeptOutOfPrompt() : new Set<string>();
      const prompt = this._injectToolContextToPrompt(state, hidden);
      if (prompt) {
        messages.push({ role: "system", content: prompt });
        logger.info("📋 Injected tool context into system prompt (existing session_id found)");
      }
    } catch (e) {
      logger.warning("Failed to validate/inject tool context state: %s. Continuing without it.", e);
    }
  }

  private async loadHistory(agent: BaseAgent, sessionId: string, messages: Dict[]): Promise<void> {
    try {
      const turns = agent.config?.sessionHistoryTurns ?? 20;
      if (turns === 0) return; // explicitly disabled: skip the Redis call
      const history = await (
        this._sessionService as NonNullable<MessageBuilderOptions["sessionService"]>
      ).getConversationHistory(sessionId, turns);
      if (history.length > 0) {
        logger.debug(
          "🔄 SESSION HISTORY: Retrieved %s short-term messages using session_id=%s",
          history.length,
          logId(sessionId),
        );
      }
      messages.push(...history);
    } catch (e) {
      if (e instanceof SessionNotFoundError) {
        logger.warning(
          "No history loaded: session %r does not exist (it was never created via get_or_create_session). Run continues without prior context.",
          logId(sessionId),
        );
      } else {
        logger.warning("Failed to load session history: %s", e);
      }
    }
  }

  /**
   * The tool-context system prompt block, or `null` when empty. `hiddenNamespaces` are not shown
   * to the model, so they are not told about either ("A session already exists").
   */
  _injectToolContextToPrompt(
    contextState: ToolContextState,
    hiddenNamespaces: Iterable<string> = [],
  ): string | null {
    if (contextState.isEmpty()) return null;
    const hidden = new Set(hiddenNamespaces);
    const base = contextState.toPromptContext(hidden);
    if (base === null || base === undefined) return null;
    const hasSessionId = contextState
      .getAllNamespaces()
      .some((ns) => !hidden.has(ns) && pyTruthy(contextState.get(ns, "session_id")));
    return hasSessionId ? `${base}\n\n${SESSION_EXISTS}` : base;
  }
}

/** Python `dict.setdefault(key, value)`. */
function setDefault(d: Dict | null | undefined, key: string, value: unknown): void {
  if (d && !Object.hasOwn(d, key)) d[key] = value;
}

const isTextPart = (p: unknown): p is { type: "text"; text: string } =>
  isPlainObject(p) && p.type === "text" && typeof p.text === "string";

/** Sanitize string content, or the text parts of a (TS-only) content-part list. */
function sanitizeContent(content: unknown): unknown {
  if (!Array.isArray(content)) return sanitizeUserInput(content as string);
  return content.map((p) => (isTextPart(p) ? { ...p, text: sanitizeUserInput(p.text) } : p));
}

/**
 * Injection detection and input scanners over a content-part list: each text part is scanned (and
 * may be rewritten) on its own, then, when there are several, their joined text is scanned once
 * more (verdict only), so a phrase split across parts cannot slip past. Media parts pass as is.
 */
function screenParts(agent: BaseAgent, parts: unknown[], detect: boolean): unknown[] {
  if (detect) {
    const detected = detectInjectionPatterns(contentText(parts));
    if (detected.length > 0) {
      logger.warning(
        "Potential prompt injection detected in input to agent '%s': %s",
        agent.name,
        detected,
      );
    }
  }
  if (!agent.config?.inputScanners?.length) return parts;
  const out = parts.map((p) => (isTextPart(p) ? { ...p, text: scanInput(agent, p.text) } : p));
  if (out.filter(isTextPart).length > 1) scanInput(agent, contentText(out));
  return out;
}

/**
 * Run the agent's input scanners in order (each may rewrite the text). Unsafe →
 * `InputBlockedError`; a scanner that throws (or returns the wrong shape) blocks too (fail closed).
 */
function scanInput(agent: BaseAgent, input: string): string {
  let text = input;
  for (const scanner of agent.config.inputScanners) {
    let isSafe: boolean;
    let reason: string | null;
    try {
      const out = scanner(text);
      if (!Array.isArray(out) || out.length !== 3) {
        throw new TypeError(`cannot unpack non-iterable ${typeof out} object`);
      }
      [text, isSafe, reason] = out;
    } catch (e) {
      const failure = scannerFailureReason(scanner, e);
      logger.error("Input scanner failed — agent=%s: %s", agent.name, failure);
      // Python `raise ... from e`: the scanner's error is the cause.
      throw Object.assign(new InputBlockedError(failure, { scanner: scanner.name || "<lambda>" }), {
        cause: e,
      });
    }
    if (!isSafe) {
      // reason comes from the integrator's callable and may quote the input.
      logger.warning(
        "Input scanner blocked request — agent=%s scanner=%s reason=%s",
        agent.name,
        scanner.name || "<lambda>",
        logContent(reason),
      );
      throw new InputBlockedError(`Input blocked by scanner: ${pyStr(reason)}`, {
        scanner: reason || "",
      });
    }
  }
  return text;
}

/** The FINAL PROMPT (as content) and TOOLS (bare: names and schemas are system facts) lines. */
function logPrompt(
  agent: BaseAgent,
  messages: Dict[],
  context: RunContext,
  tools: unknown[],
): void {
  const phase1 = pyTruthy(context.metadata) ? context.metadata.tool_summary_message : null;
  let display: unknown[] = messages;
  if (pyTruthy(phase1)) {
    let at = 0;
    for (const [i, m] of messages.entries()) {
      if (m.role !== "system") break;
      at = i + 1;
    }
    display = [...messages.slice(0, at), phase1, ...messages.slice(at)];
  }
  logger.info(
    "===== FINAL PROMPT [%s] =====\n%s\n========================",
    agent.name,
    logContent(formatMessages(display)),
  );
  if (tools.length > 0) {
    logger.info(
      "===== TOOLS [%s] =====\n%s\n========================",
      agent.name,
      formatTools(tools),
    );
  }
}

MessageBuilder.prototype.prepareMessages = observe({
  name: "prepare_messages",
  captureOutput: true,
  // Python's parameter names, so the span input is keyed like the Python trace.
  argNames: ["agent", "input", "context", "tool_context_state", "tool_executor"],
  defaults: { tool_context_state: null, tool_executor: null },
})(MessageBuilder.prototype.prepareMessages);
