// Port of continuum/agent/runner.py run_stream (01-WP7): the workflow fallback, the prepare-failure
// events, the model_tier router path and the error contract. The turn loop is in stream-loop.ts;
// the producer/channel design (spec 01 §4.1) is in stream-channel.ts.
import { type PolicyStore, pyStr, useActivePolicy } from "@shyftlabs/continuum-core";
import { useRunCompressorIfEnabled } from "@shyftlabs/continuum-headroom";
import {
  forkTraceContext,
  isObservabilityDeferred,
  observabilityReady,
} from "@shyftlabs/continuum-observability";
import { StepKind, type TraceRecorder } from "@shyftlabs/continuum-trace";
import { allowInterrupts, type ResumeDecisions } from "../approval-interrupt.js";
import type { BaseAgent } from "../base.js";
import { pyTruthy } from "../execution/format.js";
import { bindTraceContext } from "../execution/run-lifecycle.js";
import { captureSnapshot, latestStepPayload, recordLlmTurn } from "../execution/trace-capture.js";
import {
  extractLastUserText,
  type ModelTierLlmClient,
  streamModelTierTurn,
} from "../smart-layer/runner-facade.js";
import { parseProductTier, tierDispatchPriority } from "../smart-layer/types.js";
import { EventType, generateRunId, ResponseStatus } from "../types/enums.js";
import { AgentEvent, AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { applyOutputScanners, lastUserPrompt } from "../utils/validation-utils.js";
import type { AgentRunner } from "./index.js";
import type { RunInput, RunOptions } from "./prepare.js";
import { planResume, type ResumePlan, withClaim } from "./resume.js";
import { channel, type Emit, StreamClosed } from "./stream-channel.js";
import { finishLoop, finishStream, type StreamRun, streamLoop } from "./stream-loop.js";
import { pauseEndData, resumeInStream } from "./stream-pause.js";
import { isModelTierRouter, isWorkflowAgent, type RouterLike, wrapRunError } from "./support.js";

type Dict = Record<string, unknown>;

/** Options of `AgentRunner.runStream`: those of `run` without `context` and `tags`. */
export type RunStreamOptions = Omit<RunOptions, "context" | "tags">;

/**
 * The event stream of one run (see `AgentRunner.runStream`). Lazy like a Python async generator:
 * nothing runs until the first pull, and each event is produced only after the previous one was
 * consumed. Breaking out early stops the run without finalizing it.
 */
export function runStream(
  runner: AgentRunner,
  agent: BaseAgent,
  input: RunInput,
  options: RunStreamOptions = {},
): AsyncGenerator<AgentEvent, void, undefined> {
  // TS-only: the producer runs in its own trace context, so a top-level stream owns its trace
  // and leaves no trace context behind for the caller's next run (Python leaks it).
  return channel<AgentEvent>((emit) =>
    forkTraceContext(() => produce(runner, agent, input, options, emit)),
  );
}

/**
 * TS-only: the event stream of a resumed paused run (see `AgentRunner.resumeStream`). The state is
 * checked and claimed on the first pull, as `resume` does when called.
 */
export function resumeStream(
  runner: AgentRunner,
  agent: BaseAgent,
  state: Dict,
  decisions: ResumeDecisions,
): AsyncGenerator<AgentEvent, void, undefined> {
  return channel<AgentEvent>((emit) =>
    forkTraceContext(async () => {
      // A workflow resumes through run(): one chunk of events, as a workflow's runStream.
      if (isWorkflowAgent(agent)) {
        await streamWorkflow(await runner.resume(agent, state, decisions), agent, "", emit);
        return;
      }
      const plan = planResume(agent, state, decisions, runner._config.runStateSecret);
      const contexts = runner._config.persistState ? runner._contextService : null;
      await withClaim(plan, contexts, () => produce(runner, agent, "", {}, emit, plan));
    }),
  );
}

async function produce(
  runner: AgentRunner,
  agent: BaseAgent,
  input: RunInput,
  o: RunStreamOptions,
  emit: Emit<AgentEvent>,
  plan: ResumePlan | null = null,
): Promise<void> {
  const event = (type: EventType, runId: string, traceId: string | null, data?: Dict) =>
    emit(new AgentEvent({ type, agentName: agent.name, runId, data: data ?? {}, traceId }));
  const inputLabel = typeof input === "string" ? input : "[messages]";
  const options: RunOptions = {
    sessionId: o.sessionId ?? null,
    conversationId: o.conversationId ?? null,
    userId: o.userId ?? null,
    maxTurns: o.maxTurns ?? null,
    traceId: o.traceId ?? null,
    metadata: o.metadata ?? null,
    requireSession: o.requireSession ?? null,
    ...(plan ? { context: plan.context } : {}),
  };

  // Workflow agents have no token stream: run to completion, then surface the result through the
  // same event contract as one chunk. Exceptions from run() propagate with no events.
  if (isWorkflowAgent(agent)) {
    await streamWorkflow(await runner.run(agent, input, options), agent, inputLabel, emit);
    return;
  }

  const startTime = Date.now();
  // TS-only: settle a pending `langfuse` import before prepare, so its spans are traced too.
  if (isObservabilityDeferred()) await observabilityReady();
  const result = await runner._prepareRun(agent, input, options, plan?.seed ?? null);
  if (!result.success) {
    const runId = generateRunId();
    const error = result.errorResponse?.error || "Input validation failed";
    const traceId = options.traceId ?? null;
    await event(EventType.RUN_ERROR, runId, traceId, { error, error_type: "ValidationError" });
    await event(EventType.RUN_END, runId, traceId, { content: "", turn_count: 0 });
    return;
  }
  const ctx = result.context as RunContext;
  const runState = result.runState as RunState;
  if (!ctx) throw new Error("assertion: _prepareRun succeeded without a context");
  bindTraceContext(agent, ctx);
  allowInterrupts(ctx);
  const s: StreamRun = {
    runner,
    agent,
    ctx,
    runState,
    result,
    startTime,
    sessionId: options.sessionId ?? null,
    scannersActive: Boolean(agent.config && agent.config.outputScanners.length > 0),
    messages: [],
    turn: 0,
    content: "",
    ev: (type, data) => event(type, ctx.runId, ctx.traceId, data),
  };
  await s.ev(EventType.RUN_START, { input: inputLabel });

  // Publish the run's policy (every llm call is model-routing gated) and a fresh Headroom
  // compressor for the producer's lifetime; both scopes end with it.
  const store = (agent.policyStore ?? null) as PolicyStore;
  await useActivePolicy(store, agent.name, ctx, () =>
    useRunCompressorIfEnabled(() => streamBody(s, input, plan)),
  );
}

async function streamBody(s: StreamRun, input: RunInput, plan: ResumePlan | null): Promise<void> {
  const { agent, ctx, runner } = s;
  try {
    s.messages = s.runState.messages ? [...s.runState.messages] : [];
    await s.ev(EventType.AGENT_START);
    if (plan && !(await resumeInStream(s, plan))) return;
    if (isModelTierRouter(agent)) {
      await streamModelTier(s, input);
      return;
    }
    if (await streamLoop(s)) await finishLoop(s);
  } catch (e) {
    if (e instanceof StreamClosed) throw e;
    await runner._finalizer.handleError(agent, ctx, s.runState, e, s.startTime);
    await s.ev(EventType.RUN_ERROR, { error: pyStr(e), error_type: errorTypeName(e) });
    await s.ev(EventType.RUN_END, { content: "", turn_count: s.turn });
    throw wrapRunError(e, agent, ctx);
  }
}

/** A workflow's response as one chunk of events (a paused one: RUN_END `interruptions`, `run_state`). */
async function streamWorkflow(
  response: AgentResponse,
  agent: BaseAgent,
  inputLabel: string,
  emit: Emit<AgentEvent>,
): Promise<void> {
  const runId = response.runId || generateRunId();
  const content = response.content || "";
  const ev = (type: EventType, data: Dict = {}) =>
    emit(new AgentEvent({ type, agentName: agent.name, runId, data, traceId: response.traceId }));
  await ev(EventType.RUN_START, { input: inputLabel });
  await ev(EventType.AGENT_START);
  if (content) {
    await ev(EventType.CONTENT_DELTA, { content });
    await ev(EventType.CONTENT_COMPLETE, { content });
  }
  if (response.status === ResponseStatus.ERROR) {
    await ev(EventType.RUN_ERROR, { error: response.error || "", error_type: "AgentError" });
  }
  await ev(EventType.AGENT_END, { turn_count: response.turnCount });
  const paused = response.interrupted
    ? pauseEndData(response.interruptions, response.runState)
    : {};
  await ev(EventType.RUN_END, { content, turn_count: response.turnCount, ...paused });
}

/** Python `type(e).__name__` (ported errors set `name` to the Python class name). */
function errorTypeName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

/** The model_tier RouterAgent path: routing events, the answer, two decision steps, turn 1. */
async function streamModelTier(s: StreamRun, input: RunInput): Promise<void> {
  const { agent, ctx, runner } = s;
  const userText = extractLastUserText(input as string | Dict[], s.messages);
  const parts: string[] = [];
  let lastRouting: Dict = {};
  try {
    const llm = runner.llmClient as unknown as ModelTierLlmClient;
    for await (const ev of streamModelTierTurn(agent as RouterLike, llm, { userText, ctx })) {
      if (ev.kind === "routing" && ev.routing && pyTruthy(ev.routing)) {
        lastRouting = ev.routing;
        await s.ev(EventType.ROUTING, ev.routing);
      } else if (ev.kind === "content_delta" && ev.text) {
        parts.push(ev.text);
        if (!s.scannersActive) await s.ev(EventType.CONTENT_DELTA, { content: ev.text });
      }
    }
  } catch (e) {
    if (e instanceof StreamClosed) throw e;
    // PARITY(py-2.1.0): re-raised inside the outer try, so handle_error runs a second time there.
    await runner._finalizer.handleError(agent, ctx, s.runState, e, s.startTime);
    throw wrapRunError(e, agent, ctx);
  }

  let content = parts.join("");
  if (s.scannersActive) content = applyOutputScanners(agent, lastUserPrompt(s.messages), content);
  const routed = Object.keys(lastRouting).length > 0;
  const tierValue = Object.hasOwn(lastRouting, "tier") ? lastRouting.tier : null;
  const tier = parseProductTier(tierValue);
  if (tier) ctx.priority = tierDispatchPriority(tier);
  if (content) await s.ev(EventType.CONTENT_COMPLETE, { content });

  // Streamed responses carry an EMPTY TokenUsage: not for billing/metering.
  const response = new AgentResponse({
    content,
    runId: ctx.runId,
    agentName: agent.name,
    status: ResponseStatus.SUCCESS,
    traceId: ctx.traceId,
    runArtifacts: routed ? { routing: lastRouting } : null,
  });

  // Decision trace: the routing decision and the answer, each with the checkpoint, captured
  // BEFORE the assistant message is appended (the snapshot is the fork resume point).
  if (ctx.recorder != null) {
    const recorder = ctx.recorder as TraceRecorder;
    const agentStack = s.runState.getAgentStackSnapshot();
    const snapshot = captureSnapshot(recorder, s.messages);
    recorder.record(StepKind.ROUTING, agent.name, {
      agentStack,
      input: userText,
      decision: lastRouting,
      rationale: routed ? `model_tier → ${pyStr(tierValue)}` : "",
      messagesSnapshot: snapshot,
    });
    const routingStep = latestStepPayload(recorder);
    if (routingStep !== null) await s.ev(EventType.DECISION_STEP, routingStep);
    recordLlmTurn(recorder, agent.name, 1, {
      content,
      hasToolCalls: false,
      usage: null,
      snapshot,
      agentStack,
      dataLabels: ctx.dataLabels,
    });
    const llmStep = latestStepPayload(recorder);
    if (llmStep !== null) await s.ev(EventType.DECISION_STEP, llmStep);
  }

  if (content) s.messages.push({ role: "assistant", content });
  await finishStream(s, response);
  await s.ev(EventType.AGENT_END, { turn_count: 1 });
  await s.ev(EventType.RUN_END, { content, turn_count: 1 });
}
