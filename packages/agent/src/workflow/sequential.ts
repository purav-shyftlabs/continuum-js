// Port of continuum/agent/workflow/sequential.py: SequentialAgent, a pipeline that runs agents in
// order, passing each one the previous output (or the full history with passFullHistory).
import { getLogger, logOpts, pySlice, pyStr } from "@shyftlabs/continuum-core";
import { SpanScope } from "@shyftlabs/continuum-observability";
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { SequentialConfig } from "../config-workflow.js";
import { AgentConfigurationError, SequentialWorkflowError } from "../exceptions.js";
import { FailStrategy, ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { TokenUsage } from "../types/usage.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { pyError } from "../utils/py-compat.js";
import { linkLineage, resumedInput, segmentByMarkers } from "./forkable.js";
import type { WorkflowResumeOptions, WorkflowRunner } from "./types.js";

const logger = getLogger("continuum.agent.workflow.sequential");

/** Constructor fields of {@link SequentialAgent}. */
export interface SequentialAgentInit extends BaseAgentInit {
  /** Sequence of agents to execute. */
  agents?: BaseAgent[];
  sequentialConfig?: SequentialConfig;
  /** Agent whose memory_config governs post-sequence memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/**
 * Executes agents sequentially like a pipeline. Each agent receives the previous agent's output
 * (default) or the full conversation history (`passFullHistory`).
 *
 * @example
 * const pipeline = new SequentialAgent({ name: "research-pipeline", agents: [researcher, writer] });
 * const result = await runner.run(pipeline, "AI in healthcare");
 */
export class SequentialAgent extends BaseAgent {
  agents: BaseAgent[];
  sequentialConfig: SequentialConfig;
  memoryAgent: BaseAgent | null;

  constructor(init: SequentialAgentInit) {
    super(init);
    this.agents = init.agents ?? [];
    this.sequentialConfig = init.sequentialConfig ?? new SequentialConfig();
    this.memoryAgent = init.memoryAgent ?? null;
    // A composite agent skips BaseAgent's validation (Python overrides __post_init__).
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (this.agents.length === 0) {
      throw new AgentConfigurationError("SequentialAgent requires at least one agent");
    }
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** Execute the sequential pipeline and return the final AgentResponse. */
  execute(inputText: string, runner: WorkflowRunner, context: RunContext): Promise<AgentResponse> {
    return this.start(inputText, runner, context, null);
  }

  /**
   * @internal TS-only: go on from the step a paused run stopped at (AgentRunner.resume hands that
   * step its resume plan); the steps before it are not re-run.
   */
  resumePaused(
    step: PausedStep,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<AgentResponse> {
    return this.start(step.input, runner, context, step);
  }

  private async start(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    from: PausedStep | null,
  ): Promise<AgentResponse> {
    // Own the one decision trace spanning all pipeline sub-agents; sub-runs share the recorder.
    const traceCreated = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;
    try {
      return await this.runPipeline(inputText, runner, context, traceCreated, from);
    } finally {
      if (context.metadata != null) delete context.metadata.pipeline_context;
    }
  }

  private async runPipeline(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    traceCreated: boolean,
    from: PausedStep | null,
  ): Promise<AgentResponse> {
    const cfg = this.sequentialConfig;
    const allResponses: AgentResponse[] = [];
    const agentsUsed: string[] = [];
    const pipelineHistory: string[] = [];
    let totalUsage = new TokenUsage();
    let currentInput = inputText;
    let paused = null as AgentResponse | null;
    const record = (agentName: string, response: AgentResponse): void => {
      allResponses.push(response);
      agentsUsed.push(agentName);
      totalUsage = totalUsage.add(response.usage);
      const content = response.content || "";
      const maxChars = cfg.pipelineContextMaxChars;
      pipelineHistory.push(
        `${agentName}: ${maxChars !== null ? pySlice(content, 0, maxChars) : content}`,
      );
      if (cfg.passFullHistory) {
        const parts = [`Original request: ${inputText}`];
        // Indexes agents by response index, as Python does (off after a skipped failure).
        allResponses.forEach((r, j) => {
          parts.push(`Step ${j + 1} (${this.agents[j]?.name}): ${pyStr(r.content)}`);
        });
        currentInput = parts.join("\n\n");
      } else {
        currentInput = response.content || "";
      }
    };
    // Resumed: what the steps before the paused one returned (their input is not needed again).
    for (const r of from?.responses ?? [])
      record(r.agent, new AgentResponse({ content: r.content }));

    const workflowSpan = new SpanScope(`workflow.sequential.${this.name}`, {
      input: {
        input_preview: inputText ? pySlice(inputText, 0, 500) : null,
        agent_count: this.agents.length,
        agents: this.agents.map((a) => a.name),
      },
      metadata: {
        workflow_type: "sequential",
        pass_full_history: cfg.passFullHistory,
        fail_strategy: cfg.failStrategy,
      },
    });
    const [result, finalResponse] = await workflowSpan.runAsync(async (wfSpan) => {
      for (const [i, agent] of this.agents.entries()) {
        if (paused !== null) break;
        if (from !== null && i < from.step) continue;
        const stepNum = i + 1;
        logger.info(
          "Sequential step %s/%s: %s",
          stepNum,
          this.agents.length,
          agent.name,
          logOpts({ extra: { run_id: context.runId, step: stepNum } }),
        );
        // Decision trace: mark the start of this pipeline stage.
        (context.recorder as TraceRecorder | null)?.recordWorkflowStep(this.name, {
          stage: i,
          label: agent.name,
          agentStack: [this.name],
        });

        const stepSpan = new SpanScope(`workflow.sequential.step.${stepNum}`, {
          input: {
            step: stepNum,
            agent_name: agent.name,
            input_preview: currentInput ? pySlice(currentInput, 0, 300) : null,
          },
          metadata: { total_steps: this.agents.length },
        });
        await stepSpan.runAsync(async (span) => {
          try {
            // Prior steps 1..N-2 as system context; the previous step is already the user input,
            // and passFullHistory already puts every step in the input.
            const background = pipelineHistory.slice(0, -1);
            if (background.length > 0 && !cfg.passFullHistory && context.metadata != null) {
              context.metadata.pipeline_context = `Prior pipeline steps in this request:\n${background.join("\n")}`;
            }
            const response = await runner.run(agent, currentInput, { context });
            if (response.interrupted) {
              // TS-only: the step paused for approval; the workflow ends paused at this step.
              paused = pausedAt(this.name, i, inputText, agentsUsed, allResponses, response);
              span.setOutput({ success: true, paused_for_approval: true });
              return;
            }
            record(agent.name, response);
            span.setOutput({
              success: true,
              response_preview: pySlice(response.content || "", 0, 200),
              turn_count: response.turnCount,
            });
          } catch (e) {
            logger.error("Sequential step %s failed: %s", stepNum, e);
            span.setError(pyStr(e));
            span.setOutput({ success: false, error: pyStr(e) });
            if (cfg.failStrategy === FailStrategy.FAIL_FAST) {
              wfSpan.setError(`Step ${stepNum} failed: ${pyStr(e)}`);
              throw new SequentialWorkflowError(
                `Step ${stepNum} (${agent.name}) failed: ${pyStr(e)}`,
                {
                  failedAgent: agent.name,
                  step: stepNum,
                  runId: context.runId,
                  originalError: e as Error,
                },
              );
            }
            currentInput = `Previous step failed: ${pyStr(e)}. Please handle this gracefully.`;
          }
        });
      }

      if (paused !== null) {
        wfSpan.setOutput({ success: true, paused_for_approval: true, agents_used: agentsUsed });
        return [paused, paused] as const;
      }
      const final =
        allResponses.at(-1) ??
        new AgentResponse({ content: "No agents executed", status: ResponseStatus.ERROR });
      wfSpan.setOutput({
        success: true,
        total_steps_executed: allResponses.length,
        agents_used: agentsUsed,
        total_tokens: totalUsage.totalTokens,
      });
      const res = new AgentResponse({
        content: final.content,
        structuredOutput: final.structuredOutput,
        agentName: this.name,
        status: ResponseStatus.SUCCESS,
        usage: totalUsage,
        turnCount: allResponses.reduce((n, r) => n + r.turnCount, 0),
        agentsUsed,
        messages: final.messages,
      });
      return [res, final] as const;
    });

    if (context.sessionId && allResponses.length > 0 && !result.interrupted) {
      await runner.saveTurn(context.sessionId, inputText, finalResponse.content || "", {
        agent: this.memoryAgent,
      });
    }
    if (traceCreated) await runner.persistDecisionTrace(context, result);
    return result;
  }

  /** Map each stepId to its pipeline stage and each stage to its first step (marker-based). */
  segmentStages(trace: WorkflowResumeOptions["parentTrace"]): ReturnType<typeof segmentByMarkers> {
    return segmentByMarkers(trace);
  }

  /**
   * Re-run the pipeline from the stage containing `fromStep`. Earlier stages are not re-run; the
   * resumed stage's input comes from its first step's checkpoint (or `override.replace_last_user`).
   * The parent run is never mutated; the new run records its lineage.
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = this.segmentStages(parentTrace);
    const found = stepStage.get(fromStep);
    if (found === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    const stageIdx = Math.min(found, this.agents.length - 1);
    const stageInput = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);

    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, stageIdx);

    // The remaining stages as a sub-pipeline sharing this recorder (no memoryAgent, as in Python).
    const tail = new SequentialAgent({
      name: this.name,
      agents: this.agents.slice(stageIdx),
      sequentialConfig: this.sequentialConfig,
    });
    const result = await tail.execute(stageInput, runner, context);
    result.runId = context.runId;
    if (created) await runner.persistDecisionTrace(context, result);
    return result;
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      agents: this.agents.map((a) => a.name),
      sequential_config: this.sequentialConfig.toDict(),
      workflow_type: "sequential",
    };
  }
}

SequentialAgent.prototype.execute = publishActivePolicy(SequentialAgent.prototype.execute);
SequentialAgent.prototype.resumePaused = publishActivePolicy(
  SequentialAgent.prototype.resumePaused,
);

/** TS-only: the step a paused pipeline stopped at (the `metadata.workflow` block of its state). */
export interface PausedStep {
  step: number;
  input: string;
  responses: { agent: string; content: string }[];
}

/** The workflow's paused response: the step's pause, its state marked with this step. */
function pausedAt(
  name: string,
  step: number,
  input: string,
  agentsUsed: string[],
  done: AgentResponse[],
  response: AgentResponse,
): AgentResponse {
  const state = JSON.parse(JSON.stringify(response.runState)) as Record<string, unknown>;
  const metadata = state.metadata as Record<string, unknown>;
  // TS-only metadata (the paused step's resume block is there already), so Python keys are unchanged.
  metadata.workflow = {
    agent: name,
    step,
    input,
    responses: done.map((r, j) => ({ agent: agentsUsed[j], content: r.content })),
  };
  state.metadata = metadata;
  return new AgentResponse({
    content: "",
    agentName: response.agentName,
    status: ResponseStatus.TOOL_CALL,
    usage: done.reduce((u, r) => u.add(r.usage), response.usage),
    turnCount: done.reduce((n, r) => n + r.turnCount, response.turnCount),
    agentsUsed: [...agentsUsed, ...response.agentsUsed],
    messages: response.messages,
    interruptions: response.interruptions,
    runState: state,
  });
}

/** Options of {@link createSequentialAgent}. */
export interface CreateSequentialAgentOptions {
  passFullHistory?: boolean;
  failStrategy?: FailStrategy;
  memoryAgent?: BaseAgent | null;
}

/** Factory function to create a sequential agent. */
export function createSequentialAgent(
  name: string,
  agents: BaseAgent[],
  options: CreateSequentialAgentOptions = {},
): SequentialAgent {
  return new SequentialAgent({
    name,
    agents,
    memoryAgent: options.memoryAgent ?? null,
    sequentialConfig: new SequentialConfig({
      passFullHistory: options.passFullHistory ?? false,
      failStrategy: options.failStrategy ?? FailStrategy.FAIL_FAST,
    }),
  });
}
