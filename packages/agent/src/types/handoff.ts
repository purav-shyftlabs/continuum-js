// Handoff types of continuum/agent/types.py: Handoff, HandoffData, HandoffResult.
import { getLogger, PyDateTime } from "@shyftlabs/continuum-core";
import { orDefault, pyGet, pyItem } from "../utils/py-compat.js";
import { HistorySummarizationMode } from "./enums.js";
import type { AgentResponse } from "./response.js";

const logger = getLogger("continuum.agent.types");

/**
 * Prefix of the synthetic tool the LLM calls to trigger a handoff.
 *
 * Single source of truth: the name is built here, parsed in `BaseAgent.isHandoffToolCall`, and
 * matched in the tool-attention router.
 */
export const HANDOFF_TOOL_PREFIX = "handoff_to_";

/** A programmatic handoff/route condition: a string, or a callable returning a boolean. */
export type Condition = string | ((...args: never[]) => boolean) | null;

/** Constructor fields of {@link Handoff}. */
export interface HandoffInit {
  /** Name of agent to hand off to. */
  targetAgent: string;
  /** Description for the LLM (when to use). */
  description: string;
  condition?: Condition;
  transferHistory?: boolean;
  summarizeHistory?: boolean;
  summarizationMode?: HistorySummarizationMode;
  /** Number of recent conversation turns for hybrid/recent_n mode (default 3). */
  recentTurns?: number;
  returnToParent?: boolean;
}

/**
 * Definition of a handoff to another agent.
 *
 * Handoffs allow an agent to delegate to another agent when appropriate. The LLM sees handoffs as
 * special tools it can call.
 */
export class Handoff {
  targetAgent: string;
  description: string;
  condition: Condition;
  transferHistory: boolean;
  summarizeHistory: boolean;
  summarizationMode: HistorySummarizationMode;
  recentTurns: number;
  returnToParent: boolean;

  constructor(init: HandoffInit) {
    this.targetAgent = init.targetAgent;
    this.description = init.description;
    this.condition = init.condition ?? null;
    this.transferHistory = init.transferHistory ?? true;
    this.summarizeHistory = init.summarizeHistory ?? true;
    this.summarizationMode = init.summarizationMode ?? HistorySummarizationMode.HYBRID;
    this.recentTurns = init.recentTurns ?? 3;
    this.returnToParent = init.returnToParent ?? true;
  }

  /** Convert handoff to a tool definition for LLM. */
  toToolDefinition(): Record<string, unknown> {
    return {
      type: "function",
      function: {
        name: `${HANDOFF_TOOL_PREFIX}${this.targetAgent}`,
        description: `Hand off the conversation to ${this.targetAgent}. ${this.description}`,
        parameters: {
          type: "object",
          properties: {
            reason: { type: "string", description: "Brief reason for the handoff" },
            context: { type: "string", description: "Additional context for the target agent" },
          },
          required: ["reason"],
        },
      },
    };
  }
}

/** Log a warning and return current time when HandoffData timestamp is missing. */
function logMissingTimestamp(handoffId: unknown): PyDateTime {
  logger.warning(
    "HandoffData '%s' missing timestamp field during deserialization. " +
      "Using current time as fallback — this may indicate data loss.",
    handoffId,
  );
  return PyDateTime.now();
}

/** Constructor fields of {@link HandoffData}. */
export interface HandoffDataInit {
  handoffId: string;
  fromAgent: string;
  toAgent: string;
  reason: string;
  context?: string | null;
  history?: Record<string, unknown>[];
  historySummary?: string | null;
  metadata?: Record<string, unknown>;
  timestamp?: PyDateTime;
}

/** Data passed during a handoff. */
export class HandoffData {
  handoffId: string;
  fromAgent: string;
  toAgent: string;
  reason: string;
  context: string | null;
  history: Record<string, unknown>[];
  historySummary: string | null;
  metadata: Record<string, unknown>;
  timestamp: PyDateTime;

  constructor(init: HandoffDataInit) {
    this.handoffId = init.handoffId;
    this.fromAgent = init.fromAgent;
    this.toAgent = init.toAgent;
    this.reason = init.reason;
    this.context = init.context ?? null;
    this.history = orDefault(init.history, []);
    this.historySummary = init.historySummary ?? null;
    this.metadata = orDefault(init.metadata, {});
    this.timestamp = init.timestamp ?? PyDateTime.now();
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      handoff_id: this.handoffId,
      from_agent: this.fromAgent,
      to_agent: this.toAgent,
      reason: this.reason,
      context: this.context,
      history: this.history,
      history_summary: this.historySummary,
      metadata: this.metadata,
      timestamp: this.timestamp.isoformat(),
    };
  }

  /** Create from dictionary (a non-string timestamp logs a warning and falls back to now). */
  static fromDict(data: Record<string, unknown>): HandoffData {
    const handoffId = pyItem<string>(data, "handoff_id");
    const fromAgent = pyItem<string>(data, "from_agent");
    const toAgent = pyItem<string>(data, "to_agent");
    const reason = pyItem<string>(data, "reason");
    const ts = data.timestamp;
    return new HandoffData({
      handoffId,
      fromAgent,
      toAgent,
      reason,
      context: pyGet(data, "context", null),
      history: pyGet(data, "history", []),
      historySummary: pyGet(data, "history_summary", null),
      metadata: pyGet(data, "metadata", {}),
      timestamp:
        typeof ts === "string"
          ? PyDateTime.fromisoformat(ts)
          : logMissingTimestamp(pyGet(data, "handoff_id", "unknown")),
    });
  }
}

/** Constructor fields of {@link HandoffResult}. */
export interface HandoffResultInit {
  handoffId: string;
  fromAgent: string;
  toAgent: string;
  success: boolean;
  response?: AgentResponse | null;
  error?: string | null;
  returnedToParent?: boolean;
}

/** Result of a handoff execution. */
export class HandoffResult {
  handoffId: string;
  fromAgent: string;
  toAgent: string;
  success: boolean;
  response: AgentResponse | null;
  error: string | null;
  returnedToParent: boolean;

  constructor(init: HandoffResultInit) {
    this.handoffId = init.handoffId;
    this.fromAgent = init.fromAgent;
    this.toAgent = init.toAgent;
    this.success = init.success;
    this.response = init.response ?? null;
    this.error = init.error ?? null;
    this.returnedToParent = init.returnedToParent ?? false;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      handoff_id: this.handoffId,
      from_agent: this.fromAgent,
      to_agent: this.toAgent,
      success: this.success,
      response: this.response ? this.response.toDict() : null,
      error: this.error,
      returned_to_parent: this.returnedToParent,
    };
  }
}
