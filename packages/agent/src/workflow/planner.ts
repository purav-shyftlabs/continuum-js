// Port of continuum/agent/workflow/planner.py: PlannerAgent decomposes a goal into a JSON plan with
// one LLM call, then executes the steps (single-agent or agent-pool mode), optionally replanning.
import {
  getLogger,
  locateContainer,
  logContent,
  pySlice,
  pyStr,
  pyStrip,
} from "@shyftlabs/continuum-core";
import { SpanScope } from "@shyftlabs/continuum-observability";
import { type DecisionTrace, StepKind, type TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { PlanningConfig } from "../config-workflow.js";
import { AgentConfigurationError, PlannerWorkflowError } from "../exceptions.js";
import { pyTruthy } from "../execution/format.js";
import { FailStrategy, ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { TokenUsage } from "../types/usage.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { pyError, pyGet } from "../utils/py-compat.js";
import { linkLineage, resumedInput, segmentByMarkers } from "./forkable.js";
import {
  type CompletedStep,
  failurePrompt,
  type PlannerMode,
  type PlanStep,
  parseSteps,
  plannerChat,
  planPrompt,
  replanPrompt,
} from "./planner-prompts.js";
import { usageOf } from "./reflection.js";
import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

export {
  type CompletedStep,
  type PlannerMode,
  type PlanStep,
  parseSteps,
} from "./planner-prompts.js";

const logger = getLogger("continuum.agent.workflow.planner");

/** Constructor fields of {@link PlannerAgent}. */
export interface PlannerAgentInit extends BaseAgentInit {
  /** Single-agent mode: one agent executes all steps. */
  agent?: BaseAgent | null;
  /** Agent-pool mode: specialist agents the planner can route steps to. */
  agents?: BaseAgent[];
  planningConfig?: PlanningConfig;
  /** Agent whose memory_config governs post-execution memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** The span surface `drive` writes to. */
export type PlannerSpan = { setOutput(o: unknown): void; setError(e: string): void };

/** Options of `PlannerAgent.drive` (Python `_drive` keyword arguments). */
export interface PlannerDriveOptions {
  workflowSpan: PlannerSpan;
  startStage: number;
  goal: string;
  llmClient: WorkflowLlmClient | null;
  initialUsage?: TokenUsage;
}

/**
 * Decomposes a high-level goal into steps, then executes them. Single-agent mode: one worker runs
 * every step. Agent-pool mode: the LLM routes each step to a named agent; a step naming an agent
 * outside `agents` is skipped (or raises with `strictAgentPool`).
 *
 * @example
 * const planner = new PlannerAgent({ name: "planner", agent: worker });
 * const result = await runner.run(planner, "Build a market research report on Tesla");
 */
export class PlannerAgent extends BaseAgent {
  agent: BaseAgent | null;
  agents: BaseAgent[];
  planningConfig: PlanningConfig;
  memoryAgent: BaseAgent | null;

  constructor(init: PlannerAgentInit) {
    super(init);
    this.agent = init.agent ?? null;
    this.agents = init.agents ?? [];
    this.planningConfig = init.planningConfig ?? new PlanningConfig();
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (!this.agent && this.agents.length === 0) {
      throw new AgentConfigurationError(
        "PlannerAgent requires either 'agent' (single-agent mode) or 'agents' (agent-pool mode)",
      );
    }
    if (this.agent && this.agents.length > 0) {
      throw new AgentConfigurationError(
        "PlannerAgent accepts either 'agent' or 'agents', not both",
      );
    }
    if (this.agents.length > 0) {
      logger.warning(
        "PlannerAgent '%s' is using agent-pool mode. The LLM can ONLY use these agents: [%s]. Any agent not in this list will be skipped. Consider single-agent mode (agent=worker) for more flexibility.",
        this.name,
        this.agents.map((a) => a.name).join(", "),
      );
    }
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** "single" with a worker agent, else "pool". */
  get mode(): PlannerMode {
    return this.agent ? "single" : "pool";
  }

  /** Decompose the goal into steps and execute them. */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<AgentResponse> {
    const llmClient = locateContainer().llmClient as WorkflowLlmClient;
    // Own the one decision trace spanning planning + every executed step.
    const created = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;
    try {
      const span = new SpanScope(`workflow.planner.${this.name}`, {
        input: { goal: pySlice(inputText, 0, 500), mode: this.mode },
        metadata: { workflow_type: "planner", mode: this.mode },
      });
      const result = await span.runAsync(async (workflowSpan) => {
        const [planSteps, planUsage] = await this.generatePlan(inputText, llmClient);
        logger.info(
          "PlannerAgent '%s' [%s mode]: generated %s steps",
          this.name,
          this.mode,
          planSteps.length,
        );
        // Stage 0 embeds the plan so a fork from a mid-plan step can recover it.
        this.recordPlanMarker(context, planSteps);
        return this.drive(planSteps, inputText, runner, context, {
          workflowSpan,
          startStage: 1,
          goal: inputText,
          llmClient,
          initialUsage: planUsage,
        });
      });
      if (context.sessionId && result.turnCount && result.status === ResponseStatus.SUCCESS) {
        await runner.saveTurn(context.sessionId, inputText, result.content || "", {
          agent: this.memoryAgent,
        });
      }
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    } finally {
      delete context.metadata.pipeline_context;
    }
  }

  /**
   * Execute the planned steps from `startStage` (1-based: stage 0 is the plan) and return the
   * final response. Shared by `execute` and `resumeFrom`.
   */
  /** @internal */
  async drive(
    plan: PlanStep[],
    input: string,
    runner: WorkflowRunner,
    context: RunContext,
    o: PlannerDriveOptions,
  ): Promise<AgentResponse> {
    const cfg = this.planningConfig;
    let planSteps = plan;
    let currentInput = input;
    let totalUsage = o.initialUsage ?? new TokenUsage();
    const completed: CompletedStep[] = [];
    const stepOutputs: { step_id: unknown; output: string }[] = [];
    const pipelineHistory: string[] = [];
    let i = o.startStage - 1;
    let executed = 0; // the max_steps cap counts agent executions only

    while (i < planSteps.length && executed < cfg.maxSteps) {
      const step = planSteps[i] as PlanStep;
      const instruction = pyGet<unknown>(step, "instruction", "");
      const stepId = pyGet<unknown>(step, "step_id", String(i + 1));
      let agent: BaseAgent;
      let agentName: string;
      if (this.agent) {
        agent = this.agent;
        agentName = agent.name;
      } else {
        agentName = pyGet(step, "agent_name", "") as string;
        const found = this.agents.find((a) => a.name === agentName);
        if (!found) {
          if (cfg.strictAgentPool) {
            o.workflowSpan.setError(`Unknown agent '${pyStr(agentName)}' at step ${pyStr(stepId)}`);
            throw new PlannerWorkflowError(
              `Step ${pyStr(stepId)} references unknown agent '${pyStr(agentName)}'. Declare it in the agents list or disable strict_agent_pool.`,
              { failedAgent: agentName, step: i + 1, runId: context.runId },
            );
          }
          logger.warning(
            "PlannerAgent: step %s references unknown agent '%s' — skipping. Add it to the agents list to fix this.",
            stepId,
            agentName,
          );
          i += 1; // a skipped step counts toward neither max_steps nor the trace
          continue;
        }
        agent = found;
      }

      // The plan is stage 0, so the step at plan index i is stage i + 1.
      (context.recorder as TraceRecorder | null)?.recordWorkflowStep(this.name, {
        stage: i + 1,
        label: agentName,
        agentStack: [this.name],
      });

      const isLastStep = i === planSteps.length - 1;
      let stepInput: string;
      if (isLastStep && stepOutputs.length > 1) {
        const history = stepOutputs
          .map((s) => `[Step ${pyStr(s.step_id)} output]\n${s.output}`)
          .join("\n\n");
        stepInput = pyTruthy(instruction)
          ? `${pyStr(instruction)}\n\nAll previous step outputs:\n${history}`
          : history;
      } else {
        stepInput = pyTruthy(instruction)
          ? `${pyStr(instruction)}\n\nInput:\n${currentInput}`
          : currentInput;
      }
      logger.info("PlannerAgent step %s → %s: %s", stepId, agentName, logContent(instruction));

      const stepSpan = new SpanScope(`workflow.planner.step.${pyStr(stepId)}`, {
        input: { agent_name: agentName, instruction },
      });
      // "continue" (replan on failure) re-runs the loop without advancing i or executed.
      const next = await stepSpan.runAsync(async (span): Promise<"advance" | "continue"> => {
        try {
          if (!isLastStep) {
            // Prior steps 1..N-2 as context; the previous step is already the [user] input.
            const background = pipelineHistory.slice(0, -1);
            if (background.length > 0) {
              context.metadata.pipeline_context = `Prior pipeline steps in this request:\n${background.join("\n")}`;
            }
          } else {
            delete context.metadata.pipeline_context;
          }
          const response = await runner.run(agent, stepInput, { context });
          // A returned ERROR (e.g. circuit breaker open) is a failed step, not an answer.
          if (response.status === ResponseStatus.ERROR) {
            throw pyError("RuntimeError", response.error || response.content || "step failed");
          }
          totalUsage = totalUsage.add(response.usage);
          completed.push({ step, output: response.content || "", success: true });
          currentInput = response.content || currentInput;
          stepOutputs.push({ step_id: stepId, output: currentInput });
          pipelineHistory.push(`${agentName}: ${pySlice(currentInput, 0, 300)}`);
          span.setOutput({
            success: true,
            output_preview: pySlice(response.content || "", 0, 200),
          });

          const remaining = planSteps.slice(i + 1);
          if (cfg.enableReplanning && remaining.length > 0) {
            const [newRemaining, usage] = await this.maybeReplan(
              o.goal,
              remaining,
              currentInput,
              o.llmClient,
            );
            totalUsage = totalUsage.add(usage);
            if (newRemaining !== null) {
              planSteps = [...planSteps.slice(0, i + 1), ...newRemaining];
              logger.info(
                "PlannerAgent: replanned after step %s — %s remaining steps",
                stepId,
                newRemaining.length,
              );
            }
          }
          return "advance";
        } catch (e) {
          logger.error("PlannerAgent step %s (%s) failed: %s", stepId, agentName, e);
          span.setError(pyStr(e));
          completed.push({ step, output: pyStr(e), success: false });
          if (cfg.replanOnFailure) {
            const [newPlan, usage] = await this.replanOnFailure(
              o.goal,
              completed,
              step,
              pyStr(e),
              o.llmClient,
            );
            totalUsage = totalUsage.add(usage);
            if (newPlan !== null) {
              planSteps = [...planSteps.slice(0, i), ...newPlan];
              logger.info(
                "PlannerAgent: replanned after failure at step %s — %s new steps",
                stepId,
                newPlan.length,
              );
              // Kept from Python: a step that keeps failing with a fresh plan can loop forever.
              return "continue";
            }
          }
          if (cfg.failStrategy === FailStrategy.FAIL_FAST) {
            o.workflowSpan.setError(`Step ${pyStr(stepId)} failed: ${pyStr(e)}`);
            const err = new PlannerWorkflowError(
              `Step ${pyStr(stepId)} (${agentName}) failed: ${pyStr(e)}`,
              { failedAgent: agentName, step: i + 1, runId: context.runId },
            );
            err.cause = e; // `raise ... from e`, without original_error
            throw err;
          }
          return "advance";
        }
      });
      if (next === "advance") {
        i += 1;
        executed += 1;
      }
    }

    o.workflowSpan.setOutput({
      steps_executed: completed.length,
      total_tokens: totalUsage.totalTokens,
    });
    const fallbackName = this.agent ? this.agent.name : "";
    const result = new AgentResponse({
      content: currentInput,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage: totalUsage,
      turnCount: completed.length,
      agentsUsed: completed
        .filter((c) => c.success)
        .map((c) => pyGet(c.step, "agent_name", fallbackName) as string),
    });
    result.runId = context.runId;
    return result;
  }

  /** Record the planning call as the stage-0 WORKFLOW_STEP, embedding the plan. */
  recordPlanMarker(context: RunContext, planSteps: PlanStep[]): void {
    (context.recorder as TraceRecorder | null)?.record(StepKind.WORKFLOW_STEP, this.name, {
      agentStack: [this.name],
      decision: { stage: 0, label: "plan", plan: planSteps },
    });
  }

  /** The plan embedded in the parent trace's stage-0 marker, if any. */
  static recoverPlan(parentTrace: DecisionTrace): PlanStep[] | null {
    for (const s of parentTrace.steps) {
      const d = s.decision as Record<string, unknown> | null;
      if (
        s.kind === StepKind.WORKFLOW_STEP &&
        d !== null &&
        typeof d === "object" &&
        d.stage === 0
      ) {
        const plan = d.plan;
        if (Array.isArray(plan)) return plan as PlanStep[];
      }
    }
    return null;
  }

  /**
   * Re-run the planner forward from the stage owning `fromStep`. Stage 0 re-plans from the
   * (possibly overridden) goal; a mid-plan stage re-uses the plan recovered from the parent trace
   * and runs forward from that step.
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = segmentByMarkers(parentTrace);
    const found = stepStage.get(fromStep);
    if (found === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    if (found === 0) {
      const newGoal =
        resumedInput(stageFirst.get(0), override, parentTrace.userQuery) || parentTrace.userQuery;
      // Own the trace here so the lineage stamp survives; execute() then neither creates nor persists.
      const created = runner.ensureRecorder(context, this.name, newGoal);
      if (created) linkLineage(context, parentTrace, fromStep, override, 0);
      const result = await this.execute(newGoal, runner, context);
      result.runId = context.runId;
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    }

    const planSteps = PlannerAgent.recoverPlan(parentTrace);
    if (planSteps === null) {
      throw pyError(
        "ValueError",
        "resume_from: cannot resume a mid-plan step — the parent trace has no recoverable plan (recorded before plan embedding existed). Fork from the plan (stage 0) to re-plan and re-execute instead.",
      );
    }
    const stageIdx = Math.max(1, Math.min(found, planSteps.length));
    const newInput = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);
    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) {
      linkLineage(context, parentTrace, fromStep, override, stageIdx);
      // The forked trace stays self-describing (and re-forkable from a mid-plan step).
      this.recordPlanMarker(context, planSteps);
    }
    context.suppressSessionLog = true;
    try {
      const span = new SpanScope(`workflow.planner.${this.name}`, {
        input: { goal: pySlice(parentTrace.userQuery, 0, 500), mode: this.mode },
        metadata: { workflow_type: "planner", mode: this.mode, resumed: true },
      });
      const result = await span.runAsync((workflowSpan) =>
        this.drive(planSteps, newInput, runner, context, {
          workflowSpan,
          startStage: stageIdx,
          goal: parentTrace.userQuery,
          llmClient: null,
        }),
      );
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    } finally {
      delete context.metadata.pipeline_context;
    }
  }

  /** @internal One LLM call that decomposes the goal; any failure gives an empty plan. */
  async generatePlan(
    goal: string,
    llmClient: WorkflowLlmClient,
  ): Promise<[PlanStep[], TokenUsage]> {
    const prompt = planPrompt(this.mode, goal, this.planningConfig.maxSteps, this.agents);
    try {
      const response = await plannerChat(llmClient, prompt, 2000, this.planningConfig, this.model);
      logger.debug("PlannerAgent raw plan response: %s", logContent(response.content));
      return [parseSteps(response.content || ""), usageOf(response.usage)];
    } catch (e) {
      logger.error("PlannerAgent plan generation failed: %s", e);
      return [[], new TokenUsage()];
    }
  }

  /** After a successful step: the new remaining steps, or null to keep the plan. */
  private async maybeReplan(
    goal: string,
    remaining: PlanStep[],
    lastOutput: string,
    llmClient: WorkflowLlmClient | null,
  ): Promise<[PlanStep[] | null, TokenUsage]> {
    const prompt = replanPrompt(this.mode, goal, remaining, lastOutput, this.agents);
    try {
      const response = await plannerChat(llmClient, prompt, 1500, this.planningConfig, this.model);
      const usage = usageOf(response.usage);
      const content = pyStrip(response.content || "");
      if (content.toUpperCase().startsWith("CONTINUE")) return [null, usage];
      const steps = parseSteps(content);
      return [pyTruthy(steps) ? steps : null, usage];
    } catch (e) {
      logger.warning("PlannerAgent replan check failed: %s", e);
      return [null, new TokenUsage()];
    }
  }

  /** After a failed step: a new plan replacing it, or null. */
  private async replanOnFailure(
    goal: string,
    completed: CompletedStep[],
    failedStep: PlanStep,
    error: string,
    llmClient: WorkflowLlmClient | null,
  ): Promise<[PlanStep[] | null, TokenUsage]> {
    const prompt = failurePrompt(this.mode, goal, completed, failedStep, error, this.agents);
    try {
      const response = await plannerChat(llmClient, prompt, 1500, this.planningConfig, this.model);
      const steps = parseSteps(response.content || "");
      return [pyTruthy(steps) ? steps : null, usageOf(response.usage)];
    } catch (e) {
      logger.warning("PlannerAgent replan-on-failure failed: %s", e);
      return [null, new TokenUsage()];
    }
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      mode: this.mode,
      agent: this.agent ? this.agent.name : null,
      agents: this.agents.map((a) => a.name),
      planning_config: this.planningConfig.toDict(),
      workflow_type: "planner",
    };
  }
}

PlannerAgent.prototype.execute = publishActivePolicy(PlannerAgent.prototype.execute);
