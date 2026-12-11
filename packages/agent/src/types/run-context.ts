// RunContext and PrepareRunResult of continuum/agent/types.py.
import { compareCodePoints } from "@shyftlabs/continuum-core";
import { orDefault } from "../utils/py-compat.js";
import type { HandoffData } from "./handoff.js";
import type { AgentResponse } from "./response.js";
import type { RunState } from "./run-state.js";
import { TokenUsage } from "./usage.js";

type Dict = Record<string, unknown>;

/** Constructor fields of {@link RunContext}. */
export interface RunContextInit {
  runId: string;
  sessionId?: string | null;
  conversationId?: string | null;
  userId?: string | null;
  traceId?: string | null;
  parentSpanId?: string | null;
  agentStack?: string[];
  handoffChain?: HandoffData[];
  retrievedMemories?: Dict[];
  maxTurns?: number;
  metadata?: Dict;
  tags?: string[];
  usage?: TokenUsage;
  isHandoff?: boolean;
  suppressSessionLog?: boolean;
  disableMemoryWrites?: boolean;
  dataLabels?: Set<string>;
  priority?: number;
  recorder?: unknown;
  langfuseTrace?: unknown;
  abortSignal?: AbortSignal | null;
}

/** Context passed through agent execution: all shared state and configuration for a run. */
export class RunContext {
  runId: string;
  sessionId: string | null;
  conversationId: string | null;
  userId: string | null;
  traceId: string | null;
  parentSpanId: string | null;
  agentStack: string[];
  handoffChain: HandoffData[];
  retrievedMemories: Dict[];
  maxTurns: number;
  /** May hold a `Set` under `promoted_tools`; `toDict` passes it through as-is, like Python. */
  metadata: Dict;
  tags: string[];
  usage: TokenUsage;
  /** Set by HandoffExecutor only: skips the Redis history load (handoff messages carry it). */
  isHandoff: boolean;
  /** Set by workflow wrappers so sub-agents skip their own session saves. */
  suppressSessionLog: boolean;
  /** Set by fork(): a what-if replay never persists facts to long-term memory. */
  disableMemoryWrites: boolean;
  /** Data-sensitivity labels (e.g. "pii"), propagated through handoffs and serialization. */
  dataLabels: Set<string>;
  /** Dispatch priority for this request (1 = lowest, 10 = highest, 5 = default). */
  priority: number;
  /** Decision-trace recorder for this run; runtime-only, shared across handoffs/branches. */
  recorder: unknown;
  /** The Langfuse trace this run reports to (Python's dynamic `_langfuse_trace`); runtime-only. */
  langfuseTrace: unknown;
  /**
   * TS-only (spec 02 §4.1): fires when a concurrent orchestrator abandons this branch on timeout,
   * standing in for Python's `task.cancel()`. Runtime-only.
   */
  abortSignal: AbortSignal | null;

  constructor(init: RunContextInit) {
    this.runId = init.runId;
    this.sessionId = init.sessionId ?? null;
    this.conversationId = init.conversationId ?? null;
    this.userId = init.userId ?? null;
    this.traceId = init.traceId ?? null;
    this.parentSpanId = init.parentSpanId ?? null;
    this.agentStack = orDefault(init.agentStack, []);
    this.handoffChain = orDefault(init.handoffChain, []);
    this.retrievedMemories = orDefault(init.retrievedMemories, []);
    this.maxTurns = orDefault(init.maxTurns, 25);
    this.metadata = orDefault(init.metadata, {});
    this.tags = orDefault(init.tags, []);
    this.usage = init.usage ?? new TokenUsage();
    this.isHandoff = init.isHandoff ?? false;
    this.suppressSessionLog = init.suppressSessionLog ?? false;
    this.disableMemoryWrites = init.disableMemoryWrites ?? false;
    this.dataLabels = init.dataLabels ?? new Set();
    this.priority = orDefault(init.priority, 5);
    this.recorder = init.recorder ?? null;
    this.langfuseTrace = init.langfuseTrace ?? null;
    this.abortSignal = init.abortSignal ?? null;
  }

  /** Convert to dictionary (runtime-only flags, recorder and trace are excluded). */
  toDict(): Dict {
    return {
      run_id: this.runId,
      session_id: this.sessionId,
      conversation_id: this.conversationId,
      user_id: this.userId,
      trace_id: this.traceId,
      parent_span_id: this.parentSpanId,
      agent_stack: this.agentStack,
      handoff_chain: this.handoffChain.map((h) => h.toDict()),
      retrieved_memories: this.retrievedMemories,
      max_turns: this.maxTurns,
      metadata: this.metadata,
      tags: this.tags,
      usage: this.usage.toDict(),
      data_labels: [...this.dataLabels].sort(compareCodePoints),
      priority: this.priority,
    };
  }

  /**
   * Add data-sensitivity labels to this run (provenance tainting). Idempotent (set semantics);
   * labels propagate forward through the run, across handoffs and serialization.
   */
  taint(...labels: string[]): void {
    for (const label of labels) this.dataLabels.add(label);
  }

  /**
   * An isolated copy for a parallel branch: mutable collections are shallow-copied, memories and
   * usage start empty, everything else (ids, flags, recorder) is shared.
   */
  branchCopy(): RunContext {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(this)) as RunContext, this);
    copy.metadata = { ...this.metadata };
    copy.retrievedMemories = [];
    copy.agentStack = [...this.agentStack];
    copy.handoffChain = [...this.handoffChain];
    copy.tags = [...this.tags];
    copy.dataLabels = new Set(this.dataLabels);
    copy.usage = new TokenUsage();
    return copy;
  }
}

/** Constructor fields of {@link PrepareRunResult}. */
export interface PrepareRunResultInit {
  success: boolean;
  context?: RunContext | null;
  runState?: RunState | null;
  userMessageIndex?: number;
  toolContextState?: unknown;
  errorResponse?: AgentResponse | null;
}

/** Result of `AgentRunner.prepareRun()`. */
export class PrepareRunResult {
  success: boolean;
  context: RunContext | null;
  runState: RunState | null;
  userMessageIndex: number;
  toolContextState: unknown;
  errorResponse: AgentResponse | null;

  constructor(init: PrepareRunResultInit) {
    this.success = init.success;
    this.context = init.context ?? null;
    this.runState = init.runState ?? null;
    this.userMessageIndex = init.userMessageIndex ?? 0;
    this.toolContextState = init.toolContextState ?? null;
    this.errorResponse = init.errorResponse ?? null;
  }
}
