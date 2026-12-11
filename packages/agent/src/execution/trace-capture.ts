// Port of continuum/agent/execution/trace_capture.py: decision-trace capture shared by the
// non-streaming executor and the streaming run loop, so both record the same steps and checkpoints
// (a streamed run is as forkable as a non-streamed one).
import { pyJsonLoads, pySlice, pyStr } from "@shyftlabs/continuum-core";
import { pyDeepCopy } from "../utils/deep-copy.js";
import { messageToDict } from "../utils/message-utils.js";
import { tcArgs, tcId, tcName } from "../utils/tool-call.js";

type Dict = Record<string, unknown>;

/** The recorder surface these helpers use (a `TraceRecorder` of `@shyftlabs/continuum-trace`). */
interface CaptureRecorder {
  checkpoint?: boolean;
  trace: { steps: unknown[] };
  recordLlmCall(agentName: string, turn: number, o: Dict): string;
  recordToolCall(
    agentName: string,
    turn: number,
    toolName: string,
    args: unknown,
    output: unknown,
    o: Dict,
  ): string;
}

/** The step fields {@link stepEventPayload} reads (a `DecisionStep`). */
interface StepLike {
  stepId: string;
  kind: string;
  agentName: string;
  decision: unknown;
  output: unknown;
  messagesSnapshot?: unknown[] | null;
  agentStack?: string[] | null;
}

/** Token counts of an LLM response (any field may be missing or null). */
export interface UsageLike {
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
}

/** Options of {@link recordLlmTurn}. */
export interface RecordLlmTurnOptions {
  content: string | null;
  hasToolCalls: boolean;
  /** `null` (e.g. streaming) records zero token counts. */
  usage: UsageLike | null;
  snapshot: Dict[] | null;
  agentStack: string[] | null;
  /** The run's taint at this step, stored so fork() can seed the resumed run. */
  dataLabels?: Iterable<string> | null;
}

/**
 * Deep-copy the exact messages sent to the model this turn — the resume point for
 * `AgentRunner.fork`. `null` without a recorder or when checkpoints are off. The copy is needed
 * because `messageToDict` returns dicts by reference. Call BEFORE this turn's assistant message
 * is appended, or a fork would replay an already-finished conversation.
 */
export function captureSnapshot(recorder: unknown, llmMessages: readonly unknown[]): Dict[] | null {
  if (recorder === null || recorder === undefined) return null;
  if (!(recorder as CaptureRecorder).checkpoint) return null;
  return pyDeepCopy(llmMessages.map((m) => messageToDict(m)));
}

/**
 * Record this turn's LLM decision step and return its id, so the turn's tool / reasoning /
 * handoff steps nest under it. `null` without a recorder.
 */
export function recordLlmTurn(
  recorder: unknown,
  agentName: string,
  turn: number,
  o: RecordLlmTurnOptions,
): string | null {
  if (recorder === null || recorder === undefined) return null;
  const u = o.usage;
  return (recorder as CaptureRecorder).recordLlmCall(agentName, turn, {
    output: o.content || "",
    decision: o.hasToolCalls ? "tool_call" : "final_answer",
    promptTokens: u ? u.promptTokens || 0 : 0,
    completionTokens: u ? u.completionTokens || 0 : 0,
    totalTokens: u ? u.totalTokens || 0 : 0,
    messagesSnapshot: o.snapshot,
    agentStack: o.agentStack,
    dataLabels: o.dataLabels ?? null,
  });
}

/** Compact summary of a recorded step for a `DECISION_STEP` streaming event. */
export function stepEventPayload(step: unknown): Dict {
  const s = step as StepLike;
  return {
    step_id: s.stepId,
    kind: s.kind,
    agent_name: s.agentName,
    decision: s.decision,
    output_preview: s.output ? pySlice(pyStr(s.output), 0, 200) : null,
    forkable: Boolean(s.messagesSnapshot && s.messagesSnapshot.length > 0),
    agent_stack: [...(s.agentStack ?? [])],
  };
}

/** Payload for the most recent step, or `null` without a recorder or steps. */
export function latestStepPayload(recorder: unknown): Dict | null {
  if (recorder === null || recorder === undefined) return null;
  const steps = (recorder as CaptureRecorder).trace.steps;
  if (steps.length === 0) return null;
  return stepEventPayload(steps[steps.length - 1]);
}

/**
 * Record one TOOL_CALL step per executed tool, pairing each call with its result by
 * `tool_call_id` (best-effort).
 */
export function recordToolSteps(
  recorder: unknown,
  agentName: string,
  turn: number,
  toolCalls: readonly unknown[],
  toolResults: readonly unknown[],
  parentId: string | null,
  agentStack: string[] | null = null,
): void {
  const rec = recorder as CaptureRecorder;
  const resultsById = new Map<string, unknown>();
  for (const r of toolResults) {
    const rid = r !== null && typeof r === "object" ? (r as Dict).tool_call_id : null;
    if (rid) resultsById.set(rid as string, (r as Dict).content);
  }
  for (const tc of toolCalls) {
    const rawArgs = tcArgs(tc);
    let args: unknown = rawArgs;
    if (typeof rawArgs === "string") {
      try {
        args = pyJsonLoads(rawArgs);
      } catch {
        args = rawArgs;
      }
    }
    rec.recordToolCall(agentName, turn, tcName(tc), args, resultsById.get(tcId(tc)) ?? null, {
      parentId,
      agentStack,
    });
  }
}
