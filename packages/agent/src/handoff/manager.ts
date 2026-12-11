// Port of continuum/agent/handoff/manager.py: validate, prepare, build and trace agent-to-agent
// handoffs (history summarization, call-stack checks, observability events).
import {
  getLogger,
  logContent,
  logOpts,
  PY_WHITESPACE_CLASS,
  pyIsoNow,
  pyStr,
} from "@shyftlabs/continuum-core";
import { fenceUntrusted } from "@shyftlabs/continuum-llm";
import { getCurrentTraceId, getProviderManager } from "@shyftlabs/continuum-observability";
import type { BaseAgent } from "../base.js";
import {
  HandoffCycleDetectedError,
  HandoffDepthExceededError,
  HandoffNotAllowedError,
} from "../exceptions.js";
import { EventType, generateHandoffId, HistorySummarizationMode } from "../types/enums.js";
import { Handoff, HandoffData, type HandoffResult } from "../types/handoff.js";
import { AgentEvent } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { type HistoryMessage, HistorySummarizer, type SummarizerLLMClient } from "./history.js";

const logger = getLogger("continuum.agent.handoff.manager");

// Envelope for the model-authored half of the handoff framing; distinct from `handoff_summary`
// so the target can tell "what the previous agent said about this transfer" from a summary.
const HANDOFF_CONTEXT_TAG = "handoff_context";

/** The agent fields the handoff manager reads (a BaseAgent, or any object of that shape). */
export type HandoffAgent = Pick<
  BaseAgent,
  "name" | "model" | "instructions" | "getHandoff" | "getToolsForLlm"
>;

/** Constructor options of {@link HandoffManager}. */
export interface HandoffManagerInit {
  /** LLM client for history summarization. */
  llmClient?: SummarizerLLMClient | null;
  /** Tracing manager for observability (kept for API parity; events go through the provider manager). */
  tracingManager?: unknown;
  /** Maximum handoff depth (default 10). */
  maxDepth?: number;
}

/** Options of {@link HandoffManager.prepareHandoff}. */
export interface PrepareHandoffOptions {
  fromAgent: HandoffAgent;
  toAgent: HandoffAgent;
  reason: string;
  messages: HistoryMessage[];
  context?: string | null;
  handoffConfig?: Handoff | null;
  runContext?: RunContext | null;
}

const LSTRIP = new RegExp(`^[${PY_WHITESPACE_CLASS}]+`);

/** Python truthiness of a message field. */
const truthy = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : v !== null && typeof v === "object" ? true : Boolean(v);

/** f"{value or ''}". */
const orEmpty = (v: unknown): string => (truthy(v) ? pyStr(v) : "");

/** `{d.get("function", {}).get("name")}` over tool dicts: undefined stands in for None. */
const functionNames = (items: unknown[]): Set<unknown> =>
  new Set(
    items.map((t) => ((t as Record<string, unknown>).function as Record<string, unknown>)?.name),
  );

/**
 * Manages agent-to-agent handoffs: history summarization, validation and authorization, the call
 * stack for return-to-parent, and observability events.
 */
export class HandoffManager {
  readonly llmClient: SummarizerLLMClient | null;
  readonly tracingManager: unknown;
  readonly maxDepth: number;

  constructor(init: HandoffManagerInit = {}) {
    this.llmClient = init.llmClient ?? null;
    this.tracingManager = init.tracingManager ?? null;
    this.maxDepth = init.maxDepth ?? 10;
  }

  /**
   * Validate that a handoff is allowed and return its definition. Checks depth, then cycles, then
   * that the handoff is declared (order matters).
   */
  validateHandoff(
    fromAgent: HandoffAgent,
    toAgentName: string,
    currentDepth = 0,
    agentStack: string[] | null = null,
  ): Handoff {
    if (currentDepth >= this.maxDepth) {
      throw new HandoffDepthExceededError({
        currentDepth,
        maxDepth: this.maxDepth,
        agentName: fromAgent.name,
      });
    }
    if (agentStack?.includes(toAgentName)) {
      throw new HandoffCycleDetectedError({
        fromAgent: fromAgent.name,
        toAgent: toAgentName,
        agentStack,
      });
    }
    const handoff = fromAgent.getHandoff(toAgentName);
    if (handoff === null || handoff === undefined) {
      throw new HandoffNotAllowedError({
        fromAgent: fromAgent.name,
        toAgent: toAgentName,
        reason: "Handoff not defined in agent configuration",
      });
    }
    return handoff;
  }

  /** True if adding `targetAgent` to the stack would create a cycle. */
  detectCycle(agentStack: string[], targetAgent: string): boolean {
    return agentStack.includes(targetAgent);
  }

  /** Prepare handoff data, including history summarization. */
  async prepareHandoff(options: PrepareHandoffOptions): Promise<HandoffData> {
    const { fromAgent, toAgent, reason, messages, runContext } = options;
    const handoff =
      options.handoffConfig ??
      fromAgent.getHandoff(toAgent.name) ??
      new Handoff({ targetAgent: toAgent.name, description: "" });
    const handoffId = generateHandoffId();

    let history: HistoryMessage[] = [];
    let historySummary: string | null = null;
    if (handoff.transferHistory && messages.length > 0) {
      if (handoff.summarizeHistory) {
        const summarizer = new HistorySummarizer({
          mode: handoff.summarizationMode,
          recentTurns: handoff.recentTurns,
        });
        history = await summarizer.summarize(messages, this.llmClient, fromAgent.model ?? null);
        if (handoff.summarizationMode !== HistorySummarizationMode.FULL) {
          historySummary = (summarizer.textSummary(messages).content as string | undefined) ?? "";
        }
      } else {
        history = [...messages];
      }
    }

    const metadata: Record<string, unknown> = {
      from_model: fromAgent.model,
      to_model: toAgent.model,
      summarization_mode: handoff.summarizeHistory ? handoff.summarizationMode : "none",
      original_message_count: messages.length,
      transferred_message_count: history.length,
    };
    if (runContext) {
      metadata.run_id = runContext.runId;
      metadata.session_id = runContext.sessionId;
      metadata.trace_id = runContext.traceId;
      metadata.handoff_depth = runContext.agentStack.length;
    }

    const handoffData = new HandoffData({
      handoffId,
      fromAgent: fromAgent.name,
      toAgent: toAgent.name,
      reason,
      context: options.context ?? null,
      history,
      historySummary,
      metadata,
    });

    logger.info(
      "Prepared handoff: %s → %s",
      fromAgent.name,
      toAgent.name,
      logOpts({
        extra: {
          handoff_id: handoffId,
          from_agent: fromAgent.name,
          to_agent: toAgent.name,
          // Written by the model about the user's request: free text, whatever the key says.
          reason: logContent(reason),
          message_count: history.length,
        },
      }),
    );
    return handoffData;
  }

  /** Build the message list for the target agent. */
  buildHandoffMessages(
    handoffData: HandoffData,
    targetAgent: HandoffAgent,
    sessionId: string | null = null,
  ): HistoryMessage[] {
    const messages: HistoryMessage[] = [];
    if (targetAgent.instructions) {
      messages.push({ role: "system", content: targetAgent.instructions });
    }

    const history = handoffData.history;
    if (history.length > 0) {
      // Pass tool call/result groups only when the target has every called tool: orphaned tool
      // messages cause 400 errors from both OpenAI and Gemini.
      const targetToolNames = functionNames(targetAgent.getToolsForLlm() ?? []);
      let i = 0;
      while (i < history.length) {
        const m = history[i] as HistoryMessage;
        const role = m.role;
        if (role === "system") {
          i++;
          continue;
        }
        if (role === "assistant" && truthy(m.tool_calls)) {
          const called = functionNames(m.tool_calls as unknown[]);
          const keep = [...called].every((n) => targetToolNames.has(n));
          if (keep) messages.push(m);
          i++;
          while (i < history.length && (history[i] as HistoryMessage).role === "tool") {
            if (keep) messages.push(history[i] as HistoryMessage);
            i++;
          }
          continue;
        }
        if (role === "tool" || (role === "assistant" && !truthy(m.content))) {
          i++;
          continue;
        }
        messages.push(m);
        i++;
      }
    }

    // F4: only SDK-authored scaffolding stays in `system`; the model-authored reason/context drop
    // to `user` inside an untrusted envelope.
    const systemParts = [`You are receiving a handoff from ${handoffData.fromAgent}.`];
    if (sessionId) systemParts.push(`session_id: ${sessionId}`);
    const scaffolding = systemParts.join("\n");
    const first = messages[0];
    if (first && first.role === "system") {
      messages[0] = { ...first, content: `${orEmpty(first.content)}\n\n${scaffolding}` };
    } else {
      messages.unshift({ role: "system", content: scaffolding });
    }

    const untrustedParts = [`Reason: ${handoffData.reason}`];
    if (handoffData.context) untrustedParts.push(`Context: ${handoffData.context}`);
    const block = fenceUntrusted(untrustedParts.join("\n"), HANDOFF_CONTEXT_TAG);

    // Merge into a trailing user message (copy, never mutate: the dicts are shared with the
    // caller's session history) so the provider never sees two user turns in a row.
    const last = messages[messages.length - 1] as HistoryMessage;
    if (last.role === "user") {
      const merged = `${orEmpty(last.content)}\n\n${block}`.replace(LSTRIP, "");
      messages[messages.length - 1] = { ...last, content: merged };
    } else {
      messages.push({ role: "user", content: block });
    }
    return messages;
  }

  /** Create an agent event for handoff tracking. */
  createHandoffEvent(
    eventType: EventType,
    handoffData: HandoffData,
    runId: string,
    additionalData: Record<string, unknown> | null = null,
  ): AgentEvent {
    const data: Record<string, unknown> = {
      handoff_id: handoffData.handoffId,
      from_agent: handoffData.fromAgent,
      to_agent: handoffData.toAgent,
      reason: handoffData.reason,
      message_count: handoffData.history.length,
    };
    if (additionalData) Object.assign(data, additionalData);
    return new AgentEvent({
      type: eventType,
      agentName:
        eventType === EventType.HANDOFF_START ? handoffData.fromAgent : handoffData.toAgent,
      runId,
      data,
      traceId: (handoffData.metadata.trace_id as string | null | undefined) ?? null,
    });
  }

  /** True when control should return to the parent agent. */
  shouldReturnToParent(handoff: Handoff, agentStack: string[]): boolean {
    return handoff.returnToParent && agentStack.length > 1;
  }

  /**
   * Trace a handoff as an EVENT (not a trace) under the current trace, so every handoff appears
   * under the single query execution trace. Never throws.
   */
  async traceHandoff(
    eventType: string,
    handoffData: HandoffData,
    runContext: RunContext | null = null,
    result: HandoffResult | null = null,
  ): Promise<void> {
    try {
      const manager = getProviderManager();
      if (!manager.isEnabled) return;
      const traceId = getCurrentTraceId() || runContext?.traceId || null;
      if (!traceId) {
        logger.debug("Cannot trace handoff - no trace context available");
        return;
      }
      const eventData: Record<string, unknown> = {
        handoff_id: handoffData.handoffId,
        from_agent: handoffData.fromAgent,
        to_agent: handoffData.toAgent,
        reason: handoffData.reason,
        context: handoffData.context,
        message_count: handoffData.history.length,
        timestamp: pyIsoNow(),
      };
      if (result) {
        eventData.success = result.success;
        eventData.returned_to_parent = result.returnedToParent;
        if (result.error) eventData.error = result.error;
      }
      let eventName = `handoff.${eventType}`;
      if (eventType === "start") {
        eventName = `handoff.${handoffData.fromAgent}→${handoffData.toAgent}`;
      } else if (eventType === "end") {
        eventName = `handoff.complete.${handoffData.toAgent}`;
      }
      manager.event({
        trace_id: traceId,
        name: eventName,
        metadata: eventData,
        level: !result || result.success ? "DEFAULT" : "ERROR",
      });
      logger.debug("Traced handoff event '%s' under trace %s", eventName, traceId);
    } catch (e) {
      logger.warning("Failed to trace handoff: %s", e);
    }
  }
}
