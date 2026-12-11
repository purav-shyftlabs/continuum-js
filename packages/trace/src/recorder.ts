// Decision-trace recorder (continuum.agent.trace.recorder). Lives on the RunContext; the executor and
// workflows call record* where spans open. Appending never does I/O and never throws into the run.
import { compareCodePoints, type PyDateTime } from "@shyftlabs/continuum-core";
import { getCurrentSpanId } from "./span-context.js";
import { DecisionStep, DecisionTrace, StepKind } from "./types.js";

/** Where a step sits: turn, parent step and the caller's handoff stack (root → … → current agent). */
export interface StepPosition {
  turn?: number;
  parentId?: string | null;
  agentStack?: string[] | null;
}

/** Options of {@link TraceRecorder.record}. */
export interface RecordOptions extends StepPosition {
  input?: unknown;
  decision?: unknown;
  rationale?: string | null;
  output?: unknown;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  latencyMs?: number;
  status?: string;
  error?: string | null;
  messagesSnapshot?: Record<string, unknown>[] | null;
  dataLabels?: Iterable<string> | null;
}

/** Options of {@link TraceRecorder.recordLlmCall}. */
export interface LlmCallOptions extends Omit<StepPosition, "turn"> {
  output?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  latencyMs?: number;
  decision?: unknown;
  messagesSnapshot?: Record<string, unknown>[] | null;
  dataLabels?: Iterable<string> | null;
}

/** Options of {@link TraceRecorder.recordToolCall}. */
export interface ToolCallOptions extends Omit<StepPosition, "turn"> {
  latencyMs?: number;
  status?: string;
  error?: string | null;
}

/** Options of {@link TraceRecorder.recordHandoff}. */
export interface HandoffOptions extends Omit<StepPosition, "turn"> {
  returnToParent?: boolean;
}

/** Options of {@link TraceRecorder.recordGuardrail}. */
export interface GuardrailOptions extends StepPosition {
  blocked?: boolean;
  modified?: boolean;
  detail?: unknown;
}

/** Options of {@link TraceRecorder.recordWorkflowStep}. */
export interface WorkflowStepOptions extends StepPosition {
  stage: number;
  label?: string;
}

// Python truthiness: an empty list or set is "not given".
const nonEmpty = <T>(v: Iterable<T> | null | undefined): T[] | null => {
  const a = v ? [...v] : [];
  return a.length ? a : null;
};

/** Collects {@link DecisionStep} records and assembles a {@link DecisionTrace}. */
export class TraceRecorder {
  checkpoint: boolean;
  /**
   * Set when an aborted branch is abandoned (spec 02 §4.1): later records are dropped so a still
   * running branch cannot add to a trace that was already absorbed. Not serialised.
   */
  closed = false;
  private readonly _trace: DecisionTrace;
  private counter = 0;

  constructor(
    runId: string,
    rootAgent: string,
    userQuery = "",
    { checkpoint = false }: { checkpoint?: boolean } = {},
  ) {
    this._trace = new DecisionTrace({ runId, rootAgent, userQuery });
    this.checkpoint = checkpoint;
  }

  /**
   * Append a step and return its id (so callers can nest children under it). `agentStack` is passed
   * per call, never read from shared state, so concurrent agents cannot clobber each other's stack.
   */
  record(kind: StepKind, agentName: string, o: RecordOptions = {}): string {
    this.counter += 1;
    const step = new DecisionStep({
      stepId: `s${this.counter}`,
      kind,
      agentName,
      turn: o.turn,
      parentId: o.parentId,
      agentStack: nonEmpty(o.agentStack) ?? [],
      input: o.input,
      decision: o.decision,
      rationale: o.rationale,
      output: o.output,
      promptTokens: o.promptTokens,
      completionTokens: o.completionTokens,
      totalTokens: o.totalTokens,
      latencyMs: o.latencyMs,
      status: o.status,
      error: o.error,
      spanId: getCurrentSpanId(),
      messagesSnapshot: o.messagesSnapshot,
      // sorted() keeps duplicates of a list input
      dataLabels: nonEmpty(o.dataLabels)?.sort(compareCodePoints) ?? [],
    });
    if (!this.closed) this._trace.add(step);
    return step.stepId;
  }

  recordLlmCall(agentName: string, turn: number, o: LlmCallOptions = {}): string {
    return this.record(StepKind.LLM_CALL, agentName, {
      turn,
      parentId: o.parentId,
      agentStack: o.agentStack,
      output: o.output === undefined ? "" : o.output,
      decision: o.decision,
      promptTokens: o.promptTokens,
      completionTokens: o.completionTokens,
      totalTokens: o.totalTokens,
      latencyMs: o.latencyMs,
      messagesSnapshot: this.checkpoint ? o.messagesSnapshot : null,
      dataLabels: o.dataLabels,
    });
  }

  recordReasoning(
    agentName: string,
    turn: number,
    thought: string,
    o: Omit<StepPosition, "turn"> = {},
  ): string {
    return this.record(StepKind.REASONING, agentName, {
      turn,
      parentId: o.parentId,
      agentStack: o.agentStack,
      decision: "think",
      rationale: thought,
    });
  }

  recordToolCall(
    agentName: string,
    turn: number,
    toolName: string,
    args: unknown,
    output: unknown,
    o: ToolCallOptions = {},
  ): string {
    return this.record(StepKind.TOOL_CALL, agentName, {
      turn,
      parentId: o.parentId,
      agentStack: o.agentStack,
      input: { tool: toolName, args },
      decision: `call ${toolName}`,
      output,
      latencyMs: o.latencyMs,
      status: o.status,
      error: o.error,
    });
  }

  /** Also appends `toAgent` to the trace's handoff chain. */
  recordHandoff(
    fromAgent: string,
    toAgent: string,
    turn: number,
    reason = "",
    o: HandoffOptions = {},
  ): string {
    if (!this.closed) this._trace.handoffChain.push(toAgent);
    return this.record(StepKind.HANDOFF, fromAgent, {
      turn,
      parentId: o.parentId,
      agentStack: o.agentStack,
      // return_to_parent lets fork() refuse to resume inside a return-to-parent child.
      decision: {
        handoff_to: toAgent,
        return_to_parent: o.returnToParent === undefined ? false : o.returnToParent,
      },
      rationale: reason,
    });
  }

  /** Record that facts were written to long-term memory. */
  recordMemoryWrite(agentName: string, facts: unknown, o: StepPosition = {}): string {
    return this.record(StepKind.MEMORY_WRITE, agentName, {
      turn: o.turn,
      parentId: o.parentId,
      agentStack: o.agentStack,
      decision: "memory_write",
      output: facts,
    });
  }

  /** Record that an input/output scanner ran and whether it blocked or modified the content. */
  recordGuardrail(agentName: string, scanner: string, o: GuardrailOptions = {}): string {
    const blocked = o.blocked === undefined ? false : o.blocked;
    return this.record(StepKind.GUARDRAIL, agentName, {
      turn: o.turn,
      parentId: o.parentId,
      agentStack: o.agentStack,
      decision: { scanner, blocked, modified: o.modified === undefined ? false : o.modified },
      output: o.detail,
      status: blocked ? "error" : "ok",
    });
  }

  /** Record a workflow stage / iteration boundary (purely structural). */
  recordWorkflowStep(workflowName: string, o: WorkflowStepOptions): string {
    return this.record(StepKind.WORKFLOW_STEP, workflowName, {
      turn: o.turn,
      parentId: o.parentId,
      agentStack: o.agentStack,
      decision: { stage: o.stage, label: o.label === undefined ? "" : o.label },
    });
  }

  /**
   * Merge a concurrent branch's steps as one contiguous segment: a WORKFLOW_STEP marker carrying
   * `stage`, then the steps (the same objects, mutated) with fresh ids, `parent_id` remapped within
   * the branch and `orchestratorName` prepended to each `agent_stack`.
   */
  absorb(
    steps: DecisionStep[],
    o: { stage: number; label: string; orchestratorName: string },
  ): void {
    if (this.closed) return;
    const name = o.orchestratorName;
    this.recordWorkflowStep(name, { stage: o.stage, label: o.label, agentStack: [name] });
    const idMap = new Map<string, string>();
    for (const st of steps) {
      this.counter += 1;
      const newId = `s${this.counter}`;
      idMap.set(st.stepId, newId);
      st.stepId = newId;
      if (st.parentId !== null && idMap.has(st.parentId))
        st.parentId = idMap.get(st.parentId) ?? null;
      const stack = st.agentStack ?? [];
      if (!stack.includes(name)) st.agentStack = [name, ...stack];
      this._trace.add(st);
    }
  }

  buildTrace(
    o: { finalResponse?: string; status?: string; completedAt?: PyDateTime | null } = {},
  ): DecisionTrace {
    this._trace.finalResponse = o.finalResponse === undefined ? "" : o.finalResponse;
    this._trace.status = o.status === undefined ? "success" : o.status;
    this._trace.completedAt = o.completedAt ?? null;
    return this._trace;
  }

  get trace(): DecisionTrace {
    return this._trace;
  }

  lastStepId(): string | null {
    return this._trace.steps.at(-1)?.stepId ?? null;
  }
}
