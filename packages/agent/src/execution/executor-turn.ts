// Tool-call handling of one executor turn (continuum/agent/execution/executor.py): think calls,
// Headroom retrieve calls, regular tools, then handoffs (sequentially, with the loop guard).
// Tool result order within a turn: think, retrieve, regular tools, handoffs.
import {
  getLogger,
  isPlainObject,
  logContent,
  pyJsonLoads,
  pyStr,
  redactMedia,
} from "@shyftlabs/continuum-core";
import { getHeadroomCompressor, RETRIEVE_TOOL_NAME } from "@shyftlabs/continuum-headroom";
import { type PendingToolCall, shareTaintUp, takeDeferred } from "../approval-interrupt.js";
import type { BaseAgent } from "../base.js";
import { HandoffLoopError } from "../exceptions.js";
import { ResponseStatus, RunStatus } from "../types/enums.js";
import type { HandoffResult } from "../types/handoff.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { ToolExecutionSummary } from "../types/tool-summary.js";
import { messageToDict } from "../utils/message-utils.js";
import { tcArgs, tcId, tcName, tcToDict } from "../utils/tool-call.js";
import type { Executor } from "./executor.js";
import {
  handoffArgs,
  handoffPayloadKey,
  IndexError,
  MAX_CONSECUTIVE_HANDOFFS,
  mergeToolSummaries,
} from "./executor-helpers.js";
import type { LoopState } from "./executor-passes.js";
import { recordToolSteps } from "./trace-capture.js";

const logger = getLogger("continuum.agent.execution.executor");

type Dict = Record<string, unknown>;

/** The span surface a turn uses (a `SpanScope`). */
export interface TurnSpan {
  addMetadata(key: string, value: unknown): void;
  setOutput(output: unknown): void;
  setError(error: string): void;
}

/** One turn's state, passed to {@link handleToolCalls}. */
export interface TurnInput {
  agent: BaseAgent;
  messages: Dict[];
  context: RunContext;
  runState: RunState;
  st: LoopState;
  turnSpan: TurnSpan;
  toolCalls: unknown[];
  llmStepId: string | null;
  agentStack: string[];
}

/** The recorder surface used here (a `TraceRecorder`). */
interface TurnRecorder {
  recordReasoning(agentName: string, turn: number, thought: string, o: Dict): string;
  recordHandoff(from: string, to: string, turn: number, reason: string, o: Dict): string;
}

function parseArgs(raw: unknown): Dict {
  try {
    const v: unknown = typeof raw === "string" ? pyJsonLoads(raw) : (raw ?? {});
    return isPlainObject(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * Handle the tool calls of a turn. Returns the run's response when a handoff without
 * return_to_parent ends the run, else `null` (continue to the next turn).
 */
export async function handleToolCalls(ex: Executor, t: TurnInput): Promise<AgentResponse | null> {
  const { agent, messages, context, runState, st, turnSpan, toolCalls, llmStepId, agentStack } = t;
  const recorder = context.recorder as TurnRecorder | null;
  const calledNames = toolCalls.map((tc) => tcName(tc));
  turnSpan.addMetadata("tool_calls", calledNames);
  logger.info("🤖 LLM requesting %s tool(s): %s", toolCalls.length, calledNames.join(", "));

  // Separate handoffs from regular tools.
  const handoffCalls: [unknown, string][] = [];
  let regular: unknown[] = [];
  for (const tc of toolCalls) {
    const [isHandoff, target] = agent.isHandoffToolCall(tcName(tc));
    if (isHandoff && target) handoffCalls.push([tc, target]);
    else regular.push(tc);
  }

  // think() is a no-op that logs the LLM's reasoning and returns immediately (ReAct step).
  const thinkCalls = regular.filter((tc) => tcName(tc) === "think");
  regular = regular.filter((tc) => tcName(tc) !== "think");
  for (const tc of thinkCalls) {
    const argsStr = tcArgs(tc);
    let thought: unknown;
    try {
      const parsed: unknown = pyJsonLoads(argsStr);
      // Python `.get("thought", "")` on a non-dict raises, landing in the except.
      if (!isPlainObject(parsed)) throw new TypeError("not a dict");
      thought = Object.hasOwn(parsed, "thought") ? parsed.thought : "";
    } catch {
      thought = pyStr(argsStr);
    }
    logger.info("💭 Agent thought: %s", logContent(thought));
    recorder?.recordReasoning(agent.name, st.turn, thought as string, {
      parentId: llmStepId,
      agentStack,
    });
    messages.push({ role: "tool", tool_call_id: tcId(tc), content: "Thought recorded." });
  }

  // Headroom CCR: the retrieve tool is internal plumbing, intercepted before dispatch so it stays
  // out of ToolService (policy gate), the decision trace and tool events.
  const retrieveCalls = regular.filter((tc) => tcName(tc) === RETRIEVE_TOOL_NAME);
  if (retrieveCalls.length > 0) {
    regular = regular.filter((tc) => tcName(tc) !== RETRIEVE_TOOL_NAME);
    const compressor = getHeadroomCompressor();
    for (const tc of retrieveCalls) {
      const raw = (tc as { function?: { arguments?: unknown } | null }).function?.arguments ?? "{}";
      const args = parseArgs(raw);
      const hash = Object.hasOwn(args, "hash") ? args.hash : "";
      const content = await compressor.resolveRetrieve(
        pyStr(hash),
        (args.query ?? null) as string | null,
      );
      messages.push({ role: "tool", tool_call_id: tcId(tc), content });
    }
    // A purely-retrieve turn is decompression plumbing, not agent work: it does not consume the
    // max_turns budget. Any real tool/handoff/think in the same turn keeps normal counting.
    if (regular.length === 0 && handoffCalls.length === 0 && thinkCalls.length === 0) st.turn -= 1;
  }

  // Regular tools (dangling tool_calls when there is no tool handler, as in Python).
  let paused: PendingToolCall[] = [];
  if (regular.length > 0 && ex._toolHandler) {
    const turnSummary = new ToolExecutionSummary();
    const results = await ex._toolHandler.executeToolsBatch(agent, regular, context, turnSummary);
    paused = pausedCalls(takeDeferred(context), regular);
    const pausedIds = new Set(paused.map((p) => p.id));
    messages.push(...results.filter((r) => !pausedIds.has(r.tool_call_id as string)));
    if (recorder != null) {
      recordToolSteps(recorder, agent.name, st.turn, regular, results, llmStepId, agentStack);
    }
    if (!turnSummary.isEmpty()) {
      if (st.summaries.length >= st.maxSummaries) {
        // Merge the oldest into the second-oldest to keep the list bounded.
        // PARITY(py-2.1.0): `pop(1)` raises IndexError when the list holds a single entry.
        if (st.summaries.length < 2) throw new IndexError("pop index out of range");
        const first = st.summaries[0] as ToolExecutionSummary;
        const second = st.summaries.splice(1, 1)[0] as ToolExecutionSummary;
        st.summaries[0] = mergeToolSummaries([first, second]) ?? first;
      }
      st.summaries.push(turnSummary);
    }
  }

  if (paused.length > 0) return pauseTurn(t, regular, handoffCalls, paused);

  // Handoffs run sequentially, after regular tools (they may end the run).
  const handoffExecutor = ex._handoffExecutor;
  if (handoffCalls.length > 0 && handoffExecutor) {
    for (const [i, [tc, target]] of handoffCalls.entries()) {
      const hc = agent.getHandoff(target);
      // Loop guard, scoped to return_to_parent handoffs (the only ones that can re-route): what
      // separates a loop from fan-out is whether the REQUEST repeats, so a changed payload breaks
      // the streak too.
      if (hc === null || hc.returnToParent) {
        const [reason, ctx] = handoffArgs(tc);
        const fp = handoffPayloadKey(reason, ctx);
        const limit = agent.config ? agent.config.maxConsecutiveHandoffs : MAX_CONSECUTIVE_HANDOFFS;
        let streak = 0;
        for (const h of [...runState.handoffChain].reverse()) {
          if (h.to_agent === target && handoffPayloadKey(h.reason, h.context) === fp) streak += 1;
          else break;
        }
        if (streak >= limit) {
          throw new HandoffLoopError({
            fromAgent: agent.name,
            toAgent: target,
            count: streak,
            runId: context.runId,
            traceId: context.traceId,
          });
        }
      }
      recorder?.recordHandoff(agent.name, target, st.turn, "", {
        parentId: llmStepId,
        agentStack,
        returnToParent: Boolean(hc?.returnToParent),
      });
      const result = await handoffExecutor.executeHandoff(
        agent,
        target,
        tc,
        messages,
        context,
        runState,
      );
      // TS-only: a target that paused pauses this run; later handoffs of the turn are not run.
      if (result.success && result.response?.interrupted) {
        for (const [later, name] of handoffCalls.slice(i + 1)) {
          messages.push(skippedHandoff(later, name));
        }
      }
      const done = settleHandoff(t, tc, target, result);
      if (done !== null) return done;
    }
  }

  runState.messages = messages.map((m) => messageToDict(m));
  turnSpan.setOutput({
    tool_calls_executed: regular.length,
    handoffs_attempted: handoffCalls.length,
    continuing_to_next_turn: true,
  });
  return null;
}

/** The part of a turn {@link settleHandoff} needs. */
export type SettleInput = Pick<TurnInput, "agent" | "messages" | "runState" | "st"> & {
  turnSpan: Pick<TurnSpan, "setOutput">;
};

/**
 * Apply one handoff's result to the parent's turn: the run's response (no return_to_parent, or the
 * target paused), else `null` (the parent goes on). Also used by AgentRunner.resume.
 */
export function settleHandoff(
  t: SettleInput,
  tc: unknown,
  target: string,
  result: HandoffResult,
): AgentResponse | null {
  const { agent, messages, runState, st, turnSpan } = t;
  if (result.success && result.response) {
    const child = result.response;
    if (child.interrupted) return pauseForChild(t, tc, target, child);
    if (agent.getHandoff(target)?.returnToParent) {
      // The child's result goes back as a tool result so the parent's LLM runs again and
      // writes the final user-facing response.
      const childContent = child.content || "";
      messages.push({ role: "tool", tool_call_id: tcId(tc), content: childContent });
      logger.info(
        "🔁 RETURN TO PARENT [%s] ← [%s]\n[tool] %s\n%s",
        agent.name,
        target,
        logContent(childContent),
        "=".repeat(30),
      );
      // The child's aggregated usage; add() merges its per-model map.
      st.totalUsage = st.totalUsage.add(child.usage);
      // Pop the target so the parent can hand off to it again on a later turn.
      runState.popAgent();
      runState.currentAgent = agent.name;
      turnSpan.setOutput({ handoff_to: target, success: true, return_to_parent: true });
      logger.info(
        "===== RETURN TURN PROMPT [%s] =====\n%s\n%s",
        agent.name,
        logContent(messages.map(promptLine).join("\n")),
        "=".repeat(30),
      );
      // Python `continue`: on to the NEXT handoff call of this turn, not the next turn.
      return null;
    }
    // No return_to_parent: the child's response is the run's response.
    if (child.content) messages.push({ role: "assistant", content: child.content });
    turnSpan.setOutput({ handoff_to: target, success: true, return_to_parent: false });
    return new AgentResponse({
      content: child.content,
      agentName: child.agentName,
      status: ResponseStatus.SUCCESS,
      usage: st.totalUsage.add(child.usage),
      turnCount: st.turn,
      handoffResult: result,
      messages,
    });
  }
  // Failed: the target is on the stack only after a post-push failure, where it sits on top.
  // Pop it regardless of return_to_parent so a retry is not mistaken for a cycle.
  if (runState.agentStack.length > 0 && runState.agentStack.at(-1) === target) {
    runState.popAgent();
    runState.currentAgent = agent.name;
  }
  messages.push({
    role: "tool",
    tool_call_id: tcId(tc),
    content: `Handoff failed: ${result.error || "Unknown error"}`,
  });
  return null;
}

/**
 * TS-only: the deferred calls this turn pauses on, in call order; none (the model is told APPROVAL
 * PENDING, as without interrupts) when tool call ids cannot key decisions.
 */
export function pausedCalls(deferred: PendingToolCall[], calls: unknown[]): PendingToolCall[] {
  if (deferred.length === 0) return [];
  const ids = calls.map((tc) => tcId(tc));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) return [];
  return ids.flatMap((id) => deferred.filter((p) => p.id === id).slice(0, 1));
}

/** TS-only: the tool message a call skipped by a pause gets, so no tool call dangles. */
export function skippedHandoff(tc: unknown, target: string): Dict {
  return {
    role: "tool",
    tool_call_id: tcId(tc),
    content: `Handoff to '${target}' was not performed: the run paused for approval. Request it again if still needed.`,
  };
}

/** TS-only: end the run paused, with the deferred calls recorded on the run state. */
function pauseTurn(
  t: TurnInput,
  regular: unknown[],
  handoffCalls: [unknown, string][],
  paused: PendingToolCall[],
): AgentResponse {
  const { agent, messages, runState, st, turnSpan } = t;
  const ids = new Set(paused.map((p) => p.id));
  // A handoff asked for in the same turn is not run: answered so no tool call dangles.
  for (const [tc, target] of handoffCalls) messages.push(skippedHandoff(tc, target));
  runState.pendingToolCalls = regular
    .filter((tc) => ids.has(tcId(tc)))
    .map((tc) => JSON.parse(JSON.stringify(tcToDict(tc))) as Dict);
  runState.status = RunStatus.WAITING_FOR_TOOL;
  runState.messages = messages.map((m) => messageToDict(m));
  delete runState.metadata[HANDOFF_FRAMES];
  shareTaintUp(t.context);
  logger.info("⏸️ Run paused for approval of %s tool call(s)", paused.length);
  turnSpan.setOutput({ paused_for_approval: [...ids] });
  return new AgentResponse({
    content: "",
    agentName: agent.name,
    status: ResponseStatus.TOOL_CALL,
    usage: st.totalUsage,
    turnCount: st.turn,
    messages,
    interruptions: paused,
  });
}

/** TS-only: run state metadata key of the parents of a target that paused (root first). */
export const HANDOFF_FRAMES = "handoff_frames";

/**
 * TS-only: record this agent as a parent frame of a handoff target that paused (its messages, turn
 * and the unanswered handoff call), so resume can come back up here. Returns the paused response.
 */
export function pauseForChild(
  t: SettleInput,
  tc: unknown,
  target: string,
  child: AgentResponse,
): AgentResponse {
  const { agent, messages, runState, st, turnSpan } = t;
  const below = runState.metadata[HANDOFF_FRAMES];
  const frame = {
    agent: agent.name,
    messages: messages.map((m) => messageToDict(m)),
    turn: st.turn,
    call_id: tcId(tc),
  };
  runState.metadata[HANDOFF_FRAMES] = [frame, ...(Array.isArray(below) ? below : [])];
  turnSpan.setOutput({ handoff_to: target, paused_for_approval: true });
  return new AgentResponse({
    content: "",
    agentName: child.agentName,
    status: ResponseStatus.TOOL_CALL,
    usage: st.totalUsage.add(child.usage),
    turnCount: st.turn,
    messages,
    interruptions: child.interruptions,
  });
}

/** `f"[{m.get('role', '?')}] {str(m.get('content', '') or '')}"`. */
export function promptLine(m: Dict): string {
  const role = Object.hasOwn(m, "role") ? m.role : "?";
  const content = Object.hasOwn(m, "content") ? m.content : "";
  return `[${pyStr(role)}] ${content ? pyStr(redactMedia(content)) : ""}`;
}
