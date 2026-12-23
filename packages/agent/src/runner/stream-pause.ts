// TS-only: pause a streamed run for approval (AgentConfig.interruptOnDefer), as run() does. The
// paused run ends with AGENT_END and a RUN_END whose data adds `interruptions` and `run_state`;
// `toResponse` keeps `run_state` off the wire and hands it to its `onPause` option.
import { getLogger } from "@shyftlabs/continuum-core";
import { hasDeferred, takeDeferred } from "../approval-interrupt.js";
import { pausedCalls } from "../execution/executor-turn.js";
import { EventType, ResponseStatus, RunStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import { messageToDict } from "../utils/message-utils.js";
import { tcId, tcToDict } from "../utils/tool-call.js";
import { finishStream, type StreamRun } from "./stream-loop.js";

const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

/** True once a call of this turn was deferred: later handoffs of the turn are not run. */
export function pausing(s: StreamRun): boolean {
  return Boolean(s.agent.config?.interruptOnDefer) && hasDeferred(s.ctx);
}

/** The tool message a handoff skipped by a pause gets, so no tool call dangles. */
export function skippedHandoff(tc: unknown, target: string): Dict {
  return {
    role: "tool",
    tool_call_id: tcId(tc),
    content: `Handoff to '${target}' was not performed: the run paused for approval. Request it again if still needed.`,
  };
}

/**
 * After a turn's tool calls: end the stream paused when the turn deferred calls it can pause on
 * (returns true), else drop the deferrals (the model already got APPROVAL PENDING).
 */
export async function maybePause(s: StreamRun, toolCalls: unknown[]): Promise<boolean> {
  const paused = pausedCalls(takeDeferred(s.ctx), toolCalls, s.runState);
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
  logger.info("⏸️ Run paused for approval of %s tool call(s)", paused.length);
  const response = new AgentResponse({
    content: "",
    runId: s.ctx.runId,
    agentName: s.agent.name,
    status: ResponseStatus.TOOL_CALL,
    traceId: s.ctx.traceId,
    turnCount: s.turn,
    messages,
    interruptions: paused,
  });
  await finishStream(s, response);
  await s.ev(EventType.AGENT_END, { turn_count: s.turn });
  await s.ev(EventType.RUN_END, {
    content: "",
    turn_count: s.turn,
    interruptions: paused.map((p) => ({ id: p.id, tool_name: p.toolName, arguments: p.arguments })),
    run_state: response.runState,
  });
  return true;
}
