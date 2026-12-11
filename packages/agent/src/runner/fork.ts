// AgentRunner.fork (continuum/agent/runner.py): replay a past run from a step with an edit applied.
import { getLogger, type PolicyStore, useActivePolicy } from "@continuum/core";
import { useRunCompressorIfEnabled } from "@continuum/headroom";
import { ValueError } from "@continuum/llm";
import {
  applyOverride,
  checkpointEnabled,
  getTraceStore,
  StepKind,
  TraceRecorder,
} from "@continuum/trace";
import type { BaseAgent } from "../base.js";
import type { Executor } from "../execution/executor.js";
import type { RunFinalizer } from "../execution/run-finalizer.js";
import { isForkable } from "../interfaces/forkable.js";
import type { ContextService } from "../services/context-service.js";
import type { AgentResponse } from "../types/response.js";
import { createRunContext } from "../utils/context-utils.js";
import type { AgentRunner } from "./index.js";

const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

// Own keys only: a trace's agent name such as "toString" must not resolve to an Object.prototype member.
const registered = (registry: Record<string, BaseAgent>, name: string): BaseAgent | null =>
  Object.hasOwn(registry, name) ? (registry[name] as BaseAgent) : null;

/** Options of `AgentRunner.fork` (Python keyword-only arguments). */
export interface ForkOptions {
  /** Edit applied to the restored messages (see `applyOverride`, e.g. `{set_tool_result: ...}`). */
  override?: Dict | null;
  /** The agent to run; defaults to the forked step's agent looked up in the registry. */
  agent?: BaseAgent | null;
  /** Human label stored on the new run's edit metadata. */
  label?: string | null;
}

/** What `fork` needs from the runner. */
export interface ForkDeps {
  runner: AgentRunner;
  agentRegistry: Record<string, BaseAgent>;
  registerAgent(agent: BaseAgent): void;
  contextService: ContextService;
  executor: Pick<Executor, "executeLoop">;
  finalizer: Pick<RunFinalizer, "finalize">;
}

/** Re-run a past run from `fromStep` (see `AgentRunner.fork`). */
export async function forkRun(
  deps: ForkDeps,
  runId: string,
  fromStep: string,
  o: ForkOptions = {},
): Promise<AgentResponse> {
  const override = o.override ?? null;
  const startTime = Date.now();

  const parent = await getTraceStore().get(runId);
  if (parent === null || parent === undefined) {
    throw new ValueError(`fork: parent run '${runId}' not found in trace store`);
  }
  const step = parent.steps.find((s) => s.stepId === fromStep);
  if (step === undefined) {
    throw new ValueError(`fork: step '${fromStep}' not found in run '${runId}'`);
  }

  // Workflow orchestrators resume through their own control flow (the Forkable protocol).
  const orchestrator = o.agent ?? registered(deps.agentRegistry, parent.rootAgent);
  if (isForkable(orchestrator)) {
    const resumeCtx = createRunContext({
      maxTurns: (orchestrator as unknown as BaseAgent).config.maxTurns,
    });
    resumeCtx.disableMemoryWrites = true; // a fork is a hypothetical replay
    resumeCtx.dataLabels = new Set(step.dataLabels ?? []);
    return orchestrator.resumeFrom({
      parentTrace: parent,
      fromStep,
      override,
      runner: deps.runner,
      context: resumeCtx,
    });
  }

  // Resuming a child of a return-to-parent handoff cannot rebuild the parent's final answer.
  const path = new Set(step.agentStack ?? []);
  if (step.agentName) path.add(step.agentName);
  path.delete(parent.rootAgent);
  if (path.size > 0) {
    for (const s of parent.steps) {
      const d = s.decision as Dict | null;
      if (
        s.kind === StepKind.HANDOFF &&
        d !== null &&
        typeof d === "object" &&
        !Array.isArray(d) &&
        d.return_to_parent &&
        path.has(d.handoff_to as string)
      ) {
        throw new ValueError(
          `fork: step '${fromStep}' is inside a return-to-parent handoff ` +
            `(to '${String(d.handoff_to)}'), which is not forkable yet — ` +
            "resuming the child can't reconstruct the parent's final answer. " +
            "Use return_to_parent=False for handoffs you intend to fork.",
        );
      }
    }
  }

  if (step.messagesSnapshot === null || step.messagesSnapshot === undefined) {
    throw new ValueError(
      `fork: step '${fromStep}' has no message checkpoint. Enable ` +
        "DECISION_TRACE_CHECKPOINT on the original run to make it forkable.",
    );
  }

  const stepAgentName = step.agentName || parent.rootAgent;
  const target = o.agent ?? registered(deps.agentRegistry, stepAgentName);
  if (target === null) {
    throw new ValueError(
      `fork: agent '${stepAgentName}' not in registry; pass agent= explicitly ` +
        "or register it via runner.register_agent().",
    );
  }
  if (!Object.hasOwn(deps.agentRegistry, target.name)) deps.registerAgent(target);

  // Restoring the handoff stack keeps depth/cycle checks right as the run replays forward.
  const resumeStack = step.agentStack.length > 0 ? [...step.agentStack] : [target.name];
  if (resumeStack.length > 1) {
    logger.info(
      "fork: resuming multi-agent run '%s' at agent '%s' (stack: %s).",
      runId,
      target.name,
      resumeStack.join(" → "),
    );
  }

  const messages = applyOverride(step.messagesSnapshot, override) as Dict[];

  const ctx = createRunContext({ maxTurns: target.config.maxTurns });
  ctx.disableMemoryWrites = true;
  ctx.dataLabels = new Set(step.dataLabels ?? []);
  const recorder = new TraceRecorder(ctx.runId, target.name, parent.userQuery, {
    checkpoint: checkpointEnabled(),
  });
  recorder.trace.parentRunId = runId;
  recorder.trace.forkedFromStep = fromStep;
  recorder.trace.edit = { override, label: o.label ?? null };
  ctx.recorder = recorder;

  const runState = await deps.contextService.createRunState(target, ctx);
  runState.agentStack = resumeStack;
  runState.currentAgent = target.name;
  runState.messages = [...messages];

  // fork bypasses run()'s publish, so publish the policy here for the replay's gates.
  return useActivePolicy((target.policyStore ?? null) as PolicyStore, target.name, ctx, () =>
    useRunCompressorIfEnabled(async () => {
      const response = await deps.executor.executeLoop(target, messages, ctx, runState);
      if (target.onEnd) target.onEnd(target, { context: ctx, response });
      await deps.finalizer.finalize(
        target,
        ctx,
        runState,
        response,
        0,
        null,
        startTime,
        runState.messages,
      );
      return response;
    }),
  );
}
