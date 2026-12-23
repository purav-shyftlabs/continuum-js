// AgentRunner._run_workflow_agent (continuum/agent/runner.py, 01-WP6): dispatch a workflow agent to
// its execute() entry point. Moved out of runner/index.ts to keep that file under 500 lines.
import { getLogger, InvalidIdentifierError, pySlice, pyStr } from "@shyftlabs/continuum-core";
import { allowInterrupts, withoutInterrupts } from "../approval-interrupt.js";
import type { BaseAgent } from "../base.js";
import { bindTraceContext } from "../execution/run-lifecycle.js";
import { extractLastUserText } from "../smart-layer/runner-facade.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { messageToDict } from "../utils/message-utils.js";
import type { AgentRunner } from "./index.js";
import { type RunInput, type RunScopeOptions, scopedContext } from "./prepare.js";
import type { ResumePlan } from "./resume.js";
import { isPausableWorkflow, type PausableWorkflow, setStepResume } from "./resume-nested.js";
import { signRunState } from "./state-signature.js";
import { checkCircuit, wrapRunError } from "./support.js";

const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

/** A workflow agent: orchestration lives in `execute(inputText, runner, context)`. */
interface WorkflowAgent {
  execute(inputText: string, runner: AgentRunner, context: RunContext): Promise<AgentResponse>;
}

/**
 * Dispatch a workflow agent to its `execute()` after the same id validation as prepare. Message
 * building, history, memory and finalization happen inside the workflow's nested `run()` calls; no
 * circuit success/failure is recorded here. TS-only: a top-level Sequential workflow's steps may
 * pause for approval (the workflow then ends paused); a `plan` resumes one at the step that paused.
 */
export async function runWorkflowAgent(
  runner: AgentRunner,
  agent: BaseAgent,
  input: RunInput,
  options: RunScopeOptions,
  plan: ResumePlan | null = null,
): Promise<AgentResponse> {
  let context: RunContext;
  try {
    context = scopedContext(agent, options);
  } catch (e) {
    if (!(e instanceof InvalidIdentifierError)) throw e;
    const msg = pyStr(e);
    return new AgentResponse({
      content: msg,
      agentName: agent.name,
      status: ResponseStatus.ERROR,
      error: msg,
    });
  }
  const open = checkCircuit(runner._circuitBreaker, agent);
  if (open) return open;

  const step = plan?.workflow ?? null;
  const inputText =
    step !== null
      ? step.input
      : typeof input === "string"
        ? input
        : extractLastUserText((input as unknown[]).map((m) => messageToDict(m) as Dict));

  // One parent trace per request, so nested runs nest under "agent-run-<workflow>"; owned only
  // if created here (a workflow inside a workflow reuses the outer trace).
  const preview = pySlice(inputText, 0, 500);
  const ownsTrace = await runner._lifecycle.startTrace(agent, context, null, preview);
  // Bind in this frame explicitly, as run()/runStream() do, instead of relying on startTrace
  // setting the context before its first await.
  bindTraceContext(agent, context);
  logger.info("Dispatching workflow agent '%s' to its execute() entry point", agent.name);
  try {
    const { execute } = agent as unknown as WorkflowAgent;
    // A nested workflow (given its caller's context) keeps APPROVAL PENDING, as other workflows do.
    const topLevel = !options.context || plan !== null;
    if (topLevel && isPausableWorkflow(agent)) allowInterrupts(context);
    if (plan !== null) setStepResume(context, plan);
    const go = (): Promise<AgentResponse> =>
      step !== null
        ? (agent as unknown as PausableWorkflow).resumePaused(step, runner, context)
        : execute.call(agent, inputText, runner, context);
    const response = await (topLevel ? go() : withoutInterrupts(context, go));
    // The workflow added its step to the paused state: sign it again.
    const secret = runner._config.runStateSecret;
    if (response.runState !== null && secret) signRunState(response.runState, secret);
    await runner._lifecycle.endTrace(agent, context, response, ownsTrace);
    return response;
  } catch (e) {
    await runner._lifecycle.reportError(agent, context, e, null, ownsTrace);
    throw wrapRunError(e, agent, context);
  }
}
