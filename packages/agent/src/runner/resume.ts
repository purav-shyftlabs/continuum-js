// TS-only: AgentRunner.resume continues a run that paused for approval (AgentConfig.interruptOnDefer).
// The paused run is a RunState.toDict() (status "waiting_for_tool", pending_tool_calls set), so no
// new persistence format: the same JSON RunStateManager stores. Every failure path denies or throws
// a ValueError before any tool runs.
import { getLogger, isPlainObject, pyRepr, pyStr } from "@shyftlabs/continuum-core";
import { ValueError } from "@shyftlabs/continuum-llm";
import type { ToolApprovalDecision } from "@shyftlabs/continuum-tools";
import {
  presetDecisions,
  type ResumeDecisions,
  type ToolCallDecision,
  toGateDecision,
} from "../approval-interrupt.js";
import type { BaseAgent } from "../base.js";
import type { ExecutorToolHandler } from "../execution/executor.js";
import { recordToolSteps } from "../execution/trace-capture.js";
import type { ContextService } from "../services/context-service.js";
import { RunStatus } from "../types/enums.js";
import type { RunContext } from "../types/run-context.js";
import { RunState } from "../types/run-state.js";
import { createRunContext } from "../utils/context-utils.js";
import { tcArgs, tcId, tcName } from "../utils/tool-call.js";
import {
  type HandoffFrame,
  handoffFrames,
  pausedRoot,
  type WorkflowStep,
} from "./resume-frames.js";
import { verifyRunState } from "./state-signature.js";
import { isModelTierRouter, isWorkflowAgent } from "./support.js";

const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

/** @internal What prepare uses instead of building messages for a resumed run. */
export interface ResumeSeed {
  messages: Dict[];
  userMessageIndex: number;
  parentRunId: string;
}

/** @internal A validated resume: the run to rebuild and the decision for each paused call. */
export interface ResumePlan {
  seed: ResumeSeed;
  context: RunContext;
  paused: RunState;
  decisions: Map<string, ToolApprovalDecision>;
  /** Set once the paused calls are being answered (a tool may have run from then on). */
  answered: boolean;
  /** TS-only: the parents of the handoff target that paused, root first (none: paused in the root). */
  frames: HandoffFrame[];
  /** TS-only: the Sequential step that paused, when resuming a workflow (see resume-nested.ts). */
  workflow?: WorkflowStep;
}

const bad = (why: string): ValueError => new ValueError(`resume: ${why}`);
const isNonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isOptString = (v: unknown): boolean => v === null || typeof v === "string";
const isCount = (v: unknown, min: number): v is number =>
  Number.isInteger(v) && (v as number) >= min;

/**
 * The pending call ids, checked against the transcript: each pending call must be a call of the last
 * assistant message (same id, name and arguments) that no later message answers, every other call
 * of that message must be answered, and only tool messages may follow it.
 */
function checkedPendingIds(paused: RunState): string[] {
  const { messages, pendingToolCalls: pending } = paused;
  if (!Array.isArray(messages) || !messages.every(isPlainObject)) {
    throw bad("state messages must be a list of objects");
  }
  const ids = Array.isArray(pending) && pending.every(isPlainObject) ? pending.map(tcId) : [];
  if (ids.length === 0 || !ids.every(isNonEmpty) || new Set(ids).size !== ids.length) {
    throw bad("state has no valid pending_tool_calls");
  }
  const pendingSet = new Set(ids);
  const at = messages.findLastIndex((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
  const asked = new Map(
    at < 0
      ? []
      : ((messages[at] as Dict).tool_calls as unknown[]).map((tc) => [tcId(tc), tc] as const),
  );
  const after = messages.slice(at + 1);
  const answered = new Set(after.map((m) => m.tool_call_id));
  const same = (tc: unknown): boolean => {
    const call = asked.get(tcId(tc));
    return call !== undefined && tcName(call) === tcName(tc) && tcArgs(call) === tcArgs(tc);
  };
  if (
    at < 0 ||
    !after.every((m) => m.role === "tool") ||
    !pending.every((tc) => same(tc) && isNonEmpty(tcName(tc)) && !answered.has(tcId(tc))) ||
    ![...asked.keys()].every((id) => pendingSet.has(id) || answered.has(id))
  ) {
    throw bad("pending_tool_calls do not match the paused turn in messages");
  }
  return ids;
}

/**
 * Validate a paused run's JSON against `agent` and pair each paused call with its decision. With a
 * `secret` (RunnerConfig.runStateSecret) the state must carry a matching signature.
 */
export function planResume(
  agent: BaseAgent,
  state: Dict,
  decisions: ResumeDecisions,
  secret: string | null = null,
): ResumePlan {
  if (isWorkflowAgent(agent) || isModelTierRouter(agent)) {
    throw bad("workflow agents do not pause; resume the agent that did");
  }
  if (!isPlainObject(state)) throw bad("state must be the plain object from response.runState");
  if (secret) verifyRunState(state, secret);
  if (decisions != null && !isPlainObject(decisions)) {
    throw bad("decisions must be a plain object keyed by tool call id");
  }
  let paused: RunState;
  try {
    paused = RunState.fromDict(state);
  } catch (e) {
    throw bad(`state is not a run state (${pyStr(e)})`);
  }
  if (!isNonEmpty(paused.runId)) throw bad("state run_id must be a non-empty string");
  if (paused.status !== RunStatus.WAITING_FOR_TOOL) {
    throw bad(`run '${paused.runId}' is not paused for approval (status '${paused.status}')`);
  }
  const root = pausedRoot(paused);
  if (root !== agent.name) {
    throw bad(`run '${paused.runId}' paused in agent ${pyRepr(root)}, not '${agent.name}'`);
  }
  if (!isCount(paused.maxTurns, 1) || !isCount(paused.turnCount, 1)) {
    throw bad("state turn_count and max_turns must be positive integers");
  }
  if (paused.turnCount > paused.maxTurns) throw bad("state turn_count exceeds max_turns");
  if (![paused.sessionId, paused.userId, paused.traceId].every(isOptString)) {
    throw bad("state session_id, user_id and trace_id must be strings or null");
  }
  if (!Array.isArray(paused.handoffChain) || !paused.handoffChain.every(isPlainObject)) {
    throw bad("state handoff_chain must be a list of objects");
  }
  const ids = checkedPendingIds(paused);
  // Paused inside a handoff target: each parent's one open call is the handoff into the next.
  const frames = handoffFrames(paused);
  for (const f of frames) {
    checkedPendingIds({ messages: f.messages, pendingToolCalls: [f.call] } as RunState);
  }
  const rootMessages = frames[0]?.messages ?? paused.messages;
  const meta = isPlainObject(paused.metadata) ? paused.metadata.resume : undefined;
  const index = isPlainObject(meta) ? meta.user_message_index : undefined;
  // Saving the finished turn starts at this index: a wrong one would re-save history.
  if (!isPlainObject(meta) || !isCount(index, 0) || index > rootMessages.length) {
    throw bad("state metadata.resume.user_message_index is missing or invalid");
  }
  const labels = Array.isArray(meta.data_labels) ? meta.data_labels : [];
  const given: Dict = decisions ?? {};
  const pendingSet = new Set(ids);
  const unknown = Object.keys(given).filter((id) => !pendingSet.has(id));
  if (unknown.length > 0) {
    logger.warning("resume: ignoring %s decision(s) for ids that are not pending", unknown.length);
  }
  const context = createRunContext({
    sessionId: paused.sessionId,
    userId: paused.userId,
    conversationId: typeof meta.conversation_id === "string" ? meta.conversation_id : null,
    traceId: paused.traceId,
    maxTurns: paused.maxTurns,
    // The run's taint carries over, so later gates see what the paused run had read.
    dataLabels: labels.filter((l): l is string => typeof l === "string"),
  });
  const decisionOf = (id: string): ToolCallDecision | undefined =>
    (Object.hasOwn(given, id) ? given[id] : undefined) as ToolCallDecision | undefined;
  return {
    seed: {
      messages: rootMessages.map((m) => ({ ...m })),
      userMessageIndex: index,
      parentRunId: paused.runId,
    },
    context,
    paused,
    decisions: new Map(ids.map((id) => [id, toGateDecision(decisionOf(id))])),
    answered: false,
    frames,
  };
}

// Paused run ids this process is resuming or has resumed, so one state answers its calls once.
// shortcut: in-process and capped at MAX_CLAIMS (oldest dropped); across processes the persisted
// run state (RunnerConfig.persistState) takes an atomic Redis claim.
const claimed = new Set<string>();
const MAX_CLAIMS = 10_000;

/** Run `fn` holding the claim on the paused run (see {@link claimRun} and {@link releaseRun}). */
export async function withClaim<T>(
  plan: ResumePlan,
  contexts: ContextService | null,
  fn: () => Promise<T>,
): Promise<T> {
  await claimRun(plan, contexts);
  try {
    return await fn();
  } finally {
    await releaseRun(plan, contexts);
  }
}

/**
 * Claim a paused run before answering it: throws when this process already resumed it, or when its
 * persisted run state (`contexts` given, i.e. persistState on) is no longer waiting for a tool.
 */
export async function claimRun(plan: ResumePlan, contexts: ContextService | null): Promise<void> {
  const runId = plan.paused.runId;
  if (claimed.has(runId)) throw bad(`run '${runId}' was already resumed`);
  claimed.add(runId);
  if (claimed.size > MAX_CLAIMS) claimed.delete(claimed.values().next().value as string);
  if (contexts === null) return;
  let atomic: boolean | null = null;
  try {
    // Atomic across processes (Redis SET NX) when the store supports it; the status check below is not.
    atomic = await contexts.stateManager.claimResume(runId);
    if (atomic === false) throw bad(`run '${runId}' was already resumed`);
    const stored = await contexts.stateManager.load(runId);
    if (stored !== null && stored.status !== RunStatus.WAITING_FOR_TOOL) {
      throw bad(`run '${runId}' was already resumed (stored status '${stored.status}')`);
    }
    await contexts.stateManager.updateStatus(runId, RunStatus.COMPLETED);
  } catch (e) {
    claimed.delete(runId);
    // A claim this call took is given back, so a later resume can try again.
    if (atomic === true) await contexts.stateManager.releaseResume(runId).catch(() => undefined);
    throw e;
  }
}

/**
 * Release a claim when the resumed run failed before answering any paused call, so the same state
 * can be resumed again; once a call was answered the claim stays.
 */
export async function releaseRun(plan: ResumePlan, contexts: ContextService | null): Promise<void> {
  if (plan.answered) return;
  claimed.delete(plan.paused.runId);
  if (contexts === null) return;
  try {
    await contexts.stateManager.releaseResume(plan.paused.runId);
    await contexts.stateManager.updateStatus(plan.paused.runId, RunStatus.WAITING_FOR_TOOL);
  } catch (e) {
    // Runs in a finally: keep the run's own error, not this one.
    logger.warning("resume: could not mark run %s as waiting again: %s", plan.paused.runId, e);
  }
}

/** The tool message a denied paused call gets (the gate's APPROVAL DENIED wording). */
function deniedContent(name: string, d: ToolApprovalDecision): string {
  let content = `APPROVAL DENIED: '${name}' was not approved`;
  if (d.reviewer) content += ` by ${d.reviewer}`;
  content += d.reason ? `. ${d.reason}` : ".";
  return `${content} Inform the user this action needs approval and was not performed.`;
}

/**
 * Answer every paused call (in `context`: the paused handoff target's own): approved ones run through the normal tool path (policy gate included;
 * the approval gate is answered by the decision), the rest get an APPROVAL DENIED tool message.
 */
export async function answerPausedCalls(
  toolHandler: ExecutorToolHandler | null,
  agent: BaseAgent,
  plan: ResumePlan,
  context: RunContext = plan.context,
): Promise<Dict[]> {
  const { paused, decisions } = plan;
  plan.answered = true;
  const approved = new Map([...decisions].filter(([, d]) => d.approved));
  const toRun = paused.pendingToolCalls.filter((tc) => approved.has(tcId(tc)));
  let results: Dict[] = [];
  if (toRun.length > 0 && toolHandler) {
    presetDecisions(context, approved);
    try {
      results = await toolHandler.executeToolsBatch(agent, toRun, context);
    } finally {
      // Decisions answer these calls only: a later call reusing an id asks the handler again.
      presetDecisions(context, new Map());
    }
  }
  const byId = new Map(results.map((r) => [r.tool_call_id, r]));
  const answers = paused.pendingToolCalls.map((tc): Dict => {
    const id = tcId(tc);
    const name = tcName(tc);
    const d = decisions.get(id) as ToolApprovalDecision;
    if (!d.approved) return { role: "tool", tool_call_id: id, content: deniedContent(name, d) };
    return (
      byId.get(id) ?? {
        role: "tool",
        tool_call_id: id,
        content: `Error: Tool '${name}' not available`,
      }
    );
  });
  if (context.recorder != null) {
    recordToolSteps(
      context.recorder,
      agent.name,
      paused.turnCount,
      paused.pendingToolCalls,
      answers,
      null,
      [agent.name],
    );
  }
  return answers;
}
