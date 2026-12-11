// RunState of continuum/agent/types.py: the Redis-stored state of an agent run.
import { PyDateTime } from "@shyftlabs/continuum-core";
import { orDefault, pyEnum, pyGet, pyItem } from "../utils/py-compat.js";
import { RunStatus } from "./enums.js";
import { HandoffData } from "./handoff.js";
import { TokenUsage } from "./usage.js";

type Dict = Record<string, unknown>;

/** Constructor fields of {@link RunState}. */
export interface RunStateInit {
  runId: string;
  sessionId?: string | null;
  userId?: string | null;
  currentAgent?: string;
  agentStack?: string[];
  entryAgent?: string;
  messages?: Dict[];
  pendingToolCalls?: Dict[];
  handoffChain?: Dict[];
  currentHandoff?: Dict | null;
  status?: RunStatus;
  turnCount?: number;
  maxTurns?: number;
  metadata?: Dict;
  traceId?: string | null;
  parentSpanId?: string | null;
  ownsTrace?: boolean;
  createdAt?: PyDateTime;
  updatedAt?: PyDateTime;
  usage?: TokenUsage;
}

/**
 * State of an agent run.
 *
 * Stored in Redis for active runs to allow pause/resume and state recovery on failures. JS is
 * single-threaded, so the Python lock around `agentStack` is not needed.
 */
export class RunState {
  runId: string;
  sessionId: string | null;
  userId: string | null;
  currentAgent: string;
  /** Handoff call stack. */
  agentStack: string[];
  /** Original entry point. */
  entryAgent: string;
  messages: Dict[];
  pendingToolCalls: Dict[];
  /** Handoff state, stored as dicts for Redis serialization. */
  handoffChain: Dict[];
  currentHandoff: Dict | null;
  status: RunStatus;
  turnCount: number;
  maxTurns: number;
  metadata: Dict;
  traceId: string | null;
  parentSpanId: string | null;
  /**
   * Whether THIS run created (owns) the Langfuse trace and tears down the trace context on
   * completion. Runtime-only; not persisted (absent from `toDict`).
   */
  ownsTrace: boolean;
  createdAt: PyDateTime;
  updatedAt: PyDateTime;
  usage: TokenUsage;

  constructor(init: RunStateInit) {
    this.runId = init.runId;
    this.sessionId = init.sessionId ?? null;
    this.userId = init.userId ?? null;
    this.currentAgent = orDefault(init.currentAgent, "");
    this.agentStack = orDefault(init.agentStack, []);
    this.entryAgent = orDefault(init.entryAgent, "");
    this.messages = orDefault(init.messages, []);
    this.pendingToolCalls = orDefault(init.pendingToolCalls, []);
    this.handoffChain = orDefault(init.handoffChain, []);
    this.currentHandoff = init.currentHandoff ?? null;
    this.status = orDefault(init.status, RunStatus.PENDING);
    this.turnCount = orDefault(init.turnCount, 0);
    this.maxTurns = orDefault(init.maxTurns, 25);
    this.metadata = orDefault(init.metadata, {});
    this.traceId = init.traceId ?? null;
    this.parentSpanId = init.parentSpanId ?? null;
    this.ownsTrace = init.ownsTrace ?? true;
    this.createdAt = init.createdAt ?? PyDateTime.now();
    this.updatedAt = init.updatedAt ?? PyDateTime.now();
    this.usage = init.usage ?? new TokenUsage();
  }

  /** Convert handoffChain dicts to HandoffData objects. */
  getHandoffChainAsData(): HandoffData[] {
    return this.handoffChain.map((h) => HandoffData.fromDict(h));
  }

  /** Add a handoff (stores as dict for serialization). */
  addHandoff(handoff: HandoffData): void {
    this.handoffChain.push(handoff.toDict());
  }

  /** Push to agentStack. */
  pushAgent(agentName: string): void {
    this.agentStack.push(agentName);
  }

  /** Pop from agentStack (`null` when empty). */
  popAgent(): string | null {
    return this.agentStack.length > 0 ? (this.agentStack.pop() as string) : null;
  }

  /** Snapshot (copy) of agentStack. */
  getAgentStackSnapshot(): string[] {
    return [...this.agentStack];
  }

  /** Convert to dictionary for Redis storage. */
  toDict(): Dict {
    return {
      run_id: this.runId,
      session_id: this.sessionId,
      user_id: this.userId,
      current_agent: this.currentAgent,
      agent_stack: this.getAgentStackSnapshot(),
      entry_agent: this.entryAgent,
      messages: this.messages,
      pending_tool_calls: this.pendingToolCalls,
      handoff_chain: this.handoffChain,
      current_handoff: this.currentHandoff,
      status: this.status,
      turn_count: this.turnCount,
      max_turns: this.maxTurns,
      metadata: this.metadata,
      trace_id: this.traceId,
      parent_span_id: this.parentSpanId,
      created_at: this.createdAt.isoformat(),
      updated_at: this.updatedAt.isoformat(),
      usage: this.usage.toDict(),
    };
  }

  /** Create from dictionary (non-string timestamps fall back to now, without a warning). */
  static fromDict(data: Dict): RunState {
    const ts = (k: string): PyDateTime => {
      const v = data[k];
      return typeof v === "string" ? PyDateTime.fromisoformat(v) : PyDateTime.now();
    };
    return new RunState({
      runId: pyItem(data, "run_id"),
      sessionId: pyGet(data, "session_id", null),
      userId: pyGet(data, "user_id", null),
      currentAgent: pyGet(data, "current_agent", ""),
      agentStack: pyGet(data, "agent_stack", []),
      entryAgent: pyGet(data, "entry_agent", ""),
      messages: pyGet(data, "messages", []),
      pendingToolCalls: pyGet(data, "pending_tool_calls", []),
      handoffChain: pyGet(data, "handoff_chain", []),
      currentHandoff: pyGet(data, "current_handoff", null),
      status: pyEnum(RunStatus, "RunStatus", pyGet(data, "status", "pending")),
      turnCount: pyGet(data, "turn_count", 0),
      maxTurns: pyGet(data, "max_turns", 25),
      metadata: pyGet(data, "metadata", {}),
      traceId: pyGet(data, "trace_id", null),
      parentSpanId: pyGet(data, "parent_span_id", null),
      createdAt: ts("created_at"),
      updatedAt: ts("updated_at"),
      usage: TokenUsage.fromDict(pyGet(data, "usage", {})),
    });
  }

  /** Update the updatedAt timestamp. */
  updateTimestamp(): void {
    this.updatedAt = PyDateTime.now();
  }
}
