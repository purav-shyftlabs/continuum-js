// TS-only: pause a streamed run for approval (AgentConfig.interruptOnDefer), as run() does. The
// paused run ends with AGENT_END and a RUN_END whose data adds `interruptions` and `run_state`;
// `toResponse` keeps `run_state` off the wire and hands it to its `onPause` option.
import { getLogger } from "@shyftlabs/continuum-core";
import { hasDeferred, type PendingToolCall, takeDeferred } from "../approval-interrupt.js";
import {
  HANDOFF_FRAMES,
  pausedCalls,
  pauseForChild,
  skippedHandoff,
} from "../execution/executor-turn.js";
import { EventType, ResponseStatus, RunStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import { messageToDict } from "../utils/message-utils.js";
import { tcId, tcName, tcToDict } from "../utils/tool-call.js";
import { answerPausedCalls, type ResumePlan } from "./resume.js";
import { noopLevel, resumeHandoffs } from "./resume-nested.js";
import { finishStream, type StreamRun, settleStreamHandoff } from "./stream-loop.js";

export { skippedHandoff } from "../execution/executor-turn.js";

const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

/** True once a call of this turn was deferred: later handoffs of the turn are not run. */
export function pausing(s: StreamRun): boolean {
  return Boolean(s.agent.config?.interruptOnDefer) && hasDeferred(s.ctx);
}

/** The RUN_END data keys a paused run adds. */
export function pauseEndData(interruptions: PendingToolCall[], runState: Dict | null): Dict {
  return {
    interruptions: interruptions.map((p) => ({
      id: p.id,
      tool_name: p.toolName,
      arguments: p.arguments,
    })),
    run_state: runState,
  };
}

/**
 * After a turn's tool calls: end the stream paused when the turn deferred calls it can pause on
 * (returns true), else drop the deferrals (the model already got APPROVAL PENDING).
 */
export async function maybePause(s: StreamRun, toolCalls: unknown[]): Promise<boolean> {
  const paused = pausedCalls(takeDeferred(s.ctx), toolCalls);
  if (paused.length === 0) return false;
  const ids = new Set(paused.map((p) => p.id));
  const { messages, runState } = s;
  // The paused calls' APPROVAL PENDING results are removed: resume answers them.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Dict;
    if (m.role === "assistant") break;
    if (m.role === "tool" && ids.has(m.tool_call_id as string)) messages.splice(i, 1);
  }
  runState.pendingToolCalls = toolCalls
    .filter((tc) => ids.has(tcId(tc)))
    .map((tc) => JSON.parse(JSON.stringify(tcToDict(tc))) as Dict);
  runState.status = RunStatus.WAITING_FOR_TOOL;
  runState.messages = messages.map((m) => messageToDict(m));
  runState.turnCount = s.turn;
  // A streamed handoff is never popped: the root is the agent that paused.
  runState.currentAgent = s.agent.name;
  delete runState.metadata[HANDOFF_FRAMES];
  logger.info("⏸️ Run paused for approval of %s tool call(s)", paused.length);
  await endPaused(s, s.agent.name, paused);
  return true;
}

/**
 * A handoff target paused: answer the turn's other unanswered calls (not run), record the root
 * frame and end the stream paused.
 */
export async function pauseOnChild(
  s: StreamRun,
  tc: unknown,
  target: string,
  child: AgentResponse,
): Promise<void> {
  const { agent, messages } = s;
  const at = messages.findLastIndex((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
  const answered = new Set(messages.slice(at + 1).map((m) => m.tool_call_id));
  for (const call of (messages[at] as Dict).tool_calls as unknown[]) {
    const id = tcId(call);
    if (id === tcId(tc) || answered.has(id)) continue;
    const [isHandoff, name] = agent.isHandoffToolCall(tcName(call));
    messages.push(
      isHandoff && name
        ? skippedHandoff(call, name)
        : {
            role: "tool",
            tool_call_id: id,
            content: `Tool '${tcName(call)}' was not run: the run paused for approval. Request it again if still needed.`,
          },
    );
  }
  pauseForChild(noopLevel(agent, messages, s.runState, s.turn), tc, target, child);
  logger.info("⏸️ Run paused for approval inside handoff target %s", target);
  await endPaused(s, child.agentName, child.interruptions);
}

/** finalize, AGENT_END and a RUN_END carrying the paused calls and the run state. */
async function endPaused(
  s: StreamRun,
  agentName: string,
  paused: PendingToolCall[],
): Promise<void> {
  const response = new AgentResponse({
    content: "",
    runId: s.ctx.runId,
    agentName,
    status: ResponseStatus.TOOL_CALL,
    traceId: s.ctx.traceId,
    turnCount: s.turn,
    messages: s.messages,
    interruptions: paused,
  });
  await finishStream(s, response);
  await s.ev(EventType.AGENT_END, { turn_count: s.turn });
  await s.ev(EventType.RUN_END, {
    content: "",
    turn_count: s.turn,
    ...pauseEndData(paused, response.runState),
  });
}

/**
 * Answer a resumed stream's paused calls before its loop goes on (returns true). Paused inside a
 * handoff target: continue the targets, then settle the root's handoff as a streamed handoff
 * (false when that ended the stream: failed, or paused again).
 */
export async function resumeInStream(s: StreamRun, plan: ResumePlan): Promise<boolean> {
  s.runState.handoffChain = plan.paused.handoffChain;
  const top = plan.frames[0];
  if (top === undefined) {
    s.messages.push(...(await answerPausedCalls(s.runner._toolHandler, s.agent, plan)));
    s.turn = plan.paused.turnCount;
    return true;
  }
  s.turn = top.turn;
  const result = await resumeHandoffs(s.runner, s.agent, s.ctx, s.runState, plan);
  return (await settleStreamHandoff(s, top.call, result.toAgent, result)) === "break";
}
