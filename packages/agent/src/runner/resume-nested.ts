// TS-only: resume a run that paused below the agent it was started with (AgentConfig.interruptOnDefer):
// inside a handoff target (the paused target goes on, then each parent settles its handoff as a
// handoff that had not paused would) or at a Sequential workflow step (the step goes on, then the
// remaining steps run). Every check throws before any paused call is answered.
import { getLogger, logOpts, pyStr } from "@shyftlabs/continuum-core";
import { ValueError } from "@shyftlabs/continuum-llm";
import type { ResumeDecisions } from "../approval-interrupt.js";
import type { BaseAgent } from "../base.js";
import type { LoopState } from "../execution/executor-passes.js";
import { type SettleInput, settleHandoff } from "../execution/executor-turn.js";
import { handoffContext } from "../execution/handoff-executor.js";
import { generateHandoffId } from "../types/enums.js";
import { HandoffResult } from "../types/handoff.js";
import type { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { TokenUsage } from "../types/usage.js";
import { tcName } from "../utils/tool-call.js";
import type { AgentRunner } from "./index.js";
import { answerPausedCalls, planResume, type ResumePlan } from "./resume.js";
import { type HandoffFrame, type WorkflowStep, workflowStep } from "./resume-frames.js";
import { isWorkflowAgent } from "./support.js";

const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

/** A workflow that can pause at a step and go on from it (SequentialAgent). */
export interface PausableWorkflow {
  agents: BaseAgent[];
  resumePaused(
    step: WorkflowStep,
    runner: AgentRunner,
    context: RunContext,
  ): Promise<AgentResponse>;
}

/** True for a workflow agent whose steps may pause (see {@link PausableWorkflow}). */
export function isPausableWorkflow(agent: BaseAgent): boolean {
  return (
    isWorkflowAgent(agent) &&
    typeof (agent as unknown as Partial<PausableWorkflow>).resumePaused === "function"
  );
}

/**
 * `planResume` for any agent: a pausable workflow is checked against its `metadata.workflow` block
 * and the state is then planned against the step agent that paused.
 */
export function planAnyResume(
  agent: BaseAgent,
  state: Dict,
  decisions: ResumeDecisions,
  secret: string | null,
): ResumePlan {
  if (!isPausableWorkflow(agent)) return planResume(agent, state, decisions, secret);
  const steps = (agent as unknown as PausableWorkflow).agents;
  const step = workflowStep(state, agent.name, steps.length);
  const plan = planResume(steps[step.step] as BaseAgent, state, decisions, secret);
  plan.workflow = step;
  return plan;
}

// Resume plans waiting for the workflow step run that continues them, keyed by the workflow context.
const stepPlans = new WeakMap<RunContext, ResumePlan>();

/** Hand `plan` to the next run of its step agent under `context` (the workflow's). */
export function setStepResume(context: RunContext, plan: ResumePlan): void {
  stepPlans.set(context, plan);
}

/** The plan a step run of `agent` under `context` continues, taken once; else null. */
export function takeStepResume(
  context: RunContext | null | undefined,
  agent: BaseAgent,
): ResumePlan | null {
  const plan = context ? stepPlans.get(context) : undefined;
  if (plan === undefined || (plan.frames[0]?.agent ?? plan.paused.currentAgent) !== agent.name) {
    return null;
  }
  stepPlans.delete(context as RunContext);
  return plan;
}

/** A turn surface for settling a handoff outside a live turn (no span). */
export function noopLevel(
  agent: BaseAgent,
  messages: Dict[],
  runState: RunState,
  turn: number,
): SettleInput {
  const st: LoopState = { turn, totalUsage: new TokenUsage(), summaries: [], maxSummaries: 1 };
  const turnSpan = { setOutput() {} };
  return { agent, messages, runState, st, turnSpan };
}

/** The resumed run's loop: answer the paused calls, then go on where the run paused. */
export async function resumeLoop(
  runner: AgentRunner,
  agent: BaseAgent,
  messages: Dict[],
  ctx: RunContext,
  runState: RunState,
  plan: ResumePlan,
): Promise<AgentResponse> {
  runState.handoffChain = plan.paused.handoffChain;
  const top = plan.frames[0];
  if (top === undefined) {
    messages.push(...(await answerPausedCalls(runner._toolHandler, agent, plan)));
    return runner._executor.executeLoop(agent, messages, ctx, runState, plan.paused.turnCount);
  }
  const result = await resumeHandoffs(runner, agent, ctx, runState, plan);
  return continueLevel(runner, agent, messages, ctx, runState, top.turn, top.call, result);
}

/** Settle a handoff's result in its parent and, unless that ends the parent, run the parent on. */
async function continueLevel(
  runner: AgentRunner,
  agent: BaseAgent,
  messages: Dict[],
  ctx: RunContext,
  runState: RunState,
  turn: number,
  call: Dict,
  result: HandoffResult,
): Promise<AgentResponse> {
  const level = noopLevel(agent, messages, runState, turn);
  const done = settleHandoff(level, call, result.toAgent, result);
  if (done !== null) return done;
  const response = await runner._executor.executeLoop(agent, messages, ctx, runState, turn);
  response.usage = response.usage.add(level.st.totalUsage);
  return response;
}

/**
 * Continue the handoff target that paused and settle each parent below the root in turn; returns the
 * result the root's open handoff call gets (a target that pauses again pauses its parents too).
 */
export async function resumeHandoffs(
  runner: AgentRunner,
  root: BaseAgent,
  rootCtx: RunContext,
  runState: RunState,
  plan: ResumePlan,
): Promise<HandoffResult> {
  const { frames, paused } = plan;
  const names = [...frames.slice(1).map((f) => f.agent), paused.currentAgent];
  const agents = [root];
  for (const [k, name] of names.entries()) {
    const target = runner._handoffExecutor.getAgent(name);
    const [ok, to] = (agents[k] as BaseAgent).isHandoffToolCall(
      tcName((frames[k] as HandoffFrame).call),
    );
    if (target === null || !ok || to !== name) {
      throw new ValueError(
        `resume: handoff frame ${k} does not hand off to a registered '${name}'`,
      );
    }
    agents.push(target);
  }
  // Rebuild each target's context as the handoff did: the stack, then the parent's turn budget.
  const contexts = [rootCtx];
  for (const [k, f] of frames.entries()) {
    runState.turnCount = f.turn;
    runState.pushAgent((agents[k + 1] as BaseAgent).name);
    contexts.push(handoffContext(contexts[k] as RunContext, runState));
  }
  runState.currentAgent = paused.currentAgent;
  runState.turnCount = paused.turnCount;
  const n = frames.length;
  const deepest = agents[n] as BaseAgent;
  let result = await runTarget(
    agents[n - 1] as BaseAgent,
    deepest,
    contexts[n] as RunContext,
    async () => {
      const messages = paused.messages.map((m) => ({ ...m }));
      const ctx = contexts[n] as RunContext;
      messages.push(...(await answerPausedCalls(runner._toolHandler, deepest, plan, ctx)));
      return runner._executor.executeLoop(deepest, messages, ctx, runState, paused.turnCount);
    },
  );
  for (let k = n - 1; k >= 1; k--) {
    const f = frames[k] as (typeof frames)[number];
    const agent = agents[k] as BaseAgent;
    const ctx = contexts[k] as RunContext;
    const child = result;
    result = await runTarget(agents[k - 1] as BaseAgent, agent, ctx, () =>
      continueLevel(
        runner,
        agent,
        f.messages.map((m) => ({ ...m })),
        ctx,
        runState,
        f.turn,
        f.call,
        child,
      ),
    );
  }
  return result;
}

/** Run a handoff target's continuation with the hooks and failure handling of HandoffExecutor. */
async function runTarget(
  from: BaseAgent,
  target: BaseAgent,
  context: RunContext,
  fn: () => Promise<AgentResponse>,
): Promise<HandoffResult> {
  const result = (success: boolean, response: AgentResponse | null, error: string | null) =>
    new HandoffResult({
      handoffId: generateHandoffId(),
      fromAgent: from.name,
      toAgent: target.name,
      success,
      response,
      error,
    });
  let response: AgentResponse;
  try {
    response = await fn();
  } catch (e) {
    logger.error(
      "Failed to execute target agent '%s': %s",
      target.name,
      e,
      logOpts({ excInfo: e }),
    );
    if (target.onError) target.onError(target, e as Error, { context });
    return result(false, null, pyStr(e));
  }
  if (target.onEnd) target.onEnd(target, { context, response });
  return result(true, response, null);
}
