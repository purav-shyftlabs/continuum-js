// Port of continuum/agent/workflow/supervised.py: SupervisedSequentialAgent, a sequential pipeline
// where a supervisor LLM scores each step's output (0.0-1.0) and low scores are retried with the
// supervisor's feedback. A System One classifier may pre-approve a step.
import {
  getLogger,
  locateContainer,
  pyFixed,
  pyFloatRepr,
  pySlice,
  pyStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { SpanScope } from "@shyftlabs/continuum-observability";
import { requireBackend } from "@shyftlabs/continuum-system-one";
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { AgentConfigurationError, SequentialWorkflowError } from "../exceptions.js";
import { FailStrategy, ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { TokenUsage } from "../types/usage.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { pyError } from "../utils/py-compat.js";
import { linkLineage, resumedInput, segmentByMarkers } from "./forkable.js";
import { FEEDBACK_FIELD, pySplitlines, SCORE_FIELD } from "./py-pattern.js";
import { systemOneApproves } from "./quality-gate.js";
import { usageOf } from "./reflection.js";
import { SupervisedConfig } from "./supervised-config.js";

export { SupervisedConfig, type SupervisedConfigInit } from "./supervised-config.js";

import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

const logger = getLogger("continuum.agent.workflow.supervised");

/** Constructor fields of {@link SupervisedSequentialAgent}. */
export interface SupervisedSequentialAgentInit extends BaseAgentInit {
  agents?: BaseAgent[];
  supervisedConfig?: SupervisedConfig;
  /** Agent whose memory_config governs post-sequence memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** Arguments of {@link SupervisedSequentialAgent.drive} (Python keyword-only arguments). */
export interface SupervisedDriveOptions {
  startStage: number;
  originalInput: string;
}

/** `[score, feedback, usage]`; the score is null when the supervisor gave none to act on. */
export type SupervisorScore = [score: number | null, feedback: string, usage: TokenUsage];

/**
 * Sequential pipeline where a supervisor LLM evaluates each step's output (0.0-1.0). Below
 * `qualityThreshold` the step is retried with feedback; when retries run out, FAIL_FAST raises
 * SequentialWorkflowError and CONTINUE_ON_ERROR passes the best output so far on.
 *
 * @example
 * const pipeline = new SupervisedSequentialAgent({ name: "validated-pipeline",
 *   agents: [researcher, analyst, writer],
 *   supervisedConfig: new SupervisedConfig({ qualityThreshold: 0.7 }) });
 */
export class SupervisedSequentialAgent extends BaseAgent {
  agents: BaseAgent[];
  supervisedConfig: SupervisedConfig;
  memoryAgent: BaseAgent | null;

  constructor(init: SupervisedSequentialAgentInit) {
    super(init);
    this.agents = init.agents ?? [];
    this.supervisedConfig = init.supervisedConfig ?? new SupervisedConfig();
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (this.agents.length === 0) {
      throw new AgentConfigurationError("SupervisedSequentialAgent requires at least one agent");
    }
    if (this.supervisedConfig.verdictMode === "system_one_classifier") {
      // Opted in with nothing to answer is an error here, not a silent supervisor fallback.
      requireBackend(this.supervisedConfig.systemOneBackend, {
        seam: `SupervisedSequentialAgent '${this.name}'`,
      });
    }
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** Execute the supervised sequential pipeline; returns the last step's response. */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<AgentResponse> {
    // Own the one decision trace spanning all pipeline sub-agents; sub-runs share the recorder.
    const created = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;
    try {
      const result = await this.drive(inputText, runner, context, {
        startStage: 0,
        originalInput: inputText,
      });
      if (context.sessionId && result.turnCount && result.status === ResponseStatus.SUCCESS) {
        await runner.saveTurn(context.sessionId, inputText, result.content || "", {
          agent: this.memoryAgent,
        });
      }
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    } finally {
      // Python's unguarded `context.metadata.pop`: a None metadata raises.
      delete (context.metadata as Record<string, unknown>).pipeline_context;
    }
  }

  /**
   * @internal Run pipeline stages `startStage..end` (one worker-supervisor step each, retries in
   * full) and assemble the result. `startStage` is 0 for a fresh run, `k` when resuming from `k`.
   */
  async drive(
    input: string,
    runner: WorkflowRunner,
    context: RunContext,
    o: SupervisedDriveOptions,
  ): Promise<AgentResponse> {
    const cfg = this.supervisedConfig;
    const llmClient = this.getLlm();
    const allResponses: AgentResponse[] = [];
    let totalUsage = new TokenUsage();
    const agentsUsed: string[] = [];
    const pipelineHistory: string[] = [];
    let currentInput = input;
    const n = this.agents.length;

    const workflowSpan = new SpanScope(`workflow.supervised.${this.name}`, {
      input: {
        input_preview: pySlice(o.originalInput, 0, 500),
        agent_count: n,
        agents: this.agents.map((a) => a.name),
        quality_threshold: cfg.qualityThreshold,
      },
      metadata: { workflow_type: "supervised_sequential" },
    });
    const result = await workflowSpan.runAsync(async (wfSpan) => {
      for (let i = o.startStage; i < n; i++) {
        const agent = this.agents[i] as BaseAgent;
        const stepNum = i + 1;
        let bestResponse: AgentResponse | null = null;
        let bestScore = 0.0;
        // Decision trace: mark the start of this pipeline stage (0-based).
        (context.recorder as TraceRecorder | null)?.recordWorkflowStep(this.name, {
          stage: i,
          label: agent.name,
          agentStack: [this.name],
        });
        const stepSpan = new SpanScope(`workflow.supervised.step.${stepNum}`, {
          input: { step: stepNum, agent_name: agent.name },
          metadata: { total_steps: n },
        });
        const skipped = await stepSpan.runAsync(async (span) => {
          // Prior steps as system context; passFullHistory already puts them in the user message.
          if (pipelineHistory.length > 0 && !cfg.passFullHistory) {
            (context.metadata as Record<string, unknown>).pipeline_context =
              `Prior pipeline steps in this request:\n${pipelineHistory.join("\n")}`;
          }
          let attemptInput = currentInput;
          for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
            logger.info(
              "SupervisedSequential step %s/%s '%s' — attempt %s",
              stepNum,
              n,
              agent.name,
              attempt + 1,
            );
            try {
              const response = await runner.run(agent, attemptInput, { context });
              // A returned ERROR (e.g. circuit breaker open) is a failed attempt, not an answer.
              if (response.status === ResponseStatus.ERROR) {
                throw pyError("RuntimeError", response.error || response.content || "step failed");
              }
              totalUsage = totalUsage.add(response.usage);

              // A confident System One pass accepts the step with no supervisor call.
              if (cfg.verdictMode === "system_one_classifier") {
                const pPass = await systemOneApproves({
                  seam: `SupervisedSequentialAgent '${this.name}' step ${stepNum}`,
                  request: currentInput,
                  draft: response.content || "",
                  backend: cfg.systemOneBackend,
                  threshold: cfg.systemOnePassThreshold,
                });
                if (pPass !== null) {
                  bestResponse = response;
                  span.setOutput({
                    success: true,
                    decided_by: "system_one",
                    p_pass: pPass,
                    attempts: attempt + 1,
                  });
                  break;
                }
              }

              const [score, feedback, scoreUsage] = await this.scoreOutput(
                stepNum,
                agent.name,
                currentInput,
                response.content || "",
                llmClient,
              );
              totalUsage = totalUsage.add(scoreUsage);
              // No score is not a low score: keep the output unscored; a retry has nothing to act on.
              if (score === null) {
                logger.warning(
                  "SupervisedSequential step %s '%s': supervisor could not score the output (%s); keeping it unscored",
                  stepNum,
                  agent.name,
                  feedback,
                );
                bestResponse = response;
                span.setOutput({
                  success: true,
                  scored: false,
                  reason: feedback,
                  attempts: attempt + 1,
                });
                break;
              }
              logger.info(
                "SupervisedSequential step %s '%s' score=%s (threshold=%s)",
                stepNum,
                agent.name,
                pyFixed(score, 2),
                pyFloatRepr(cfg.qualityThreshold),
              );
              if (score > bestScore) {
                bestScore = score;
                bestResponse = response;
              }
              if (score >= cfg.qualityThreshold) {
                logger.info(
                  "SupervisedSequential step %s passed (score=%s)",
                  stepNum,
                  pyFixed(score, 2),
                );
                span.setOutput({ success: true, score, attempts: attempt + 1 });
                break;
              }
              if (attempt < cfg.maxRetries) {
                logger.info(
                  "SupervisedSequential step %s below threshold (score=%s) — retrying with feedback",
                  stepNum,
                  pyFixed(score, 2),
                );
                attemptInput =
                  `${currentInput}\n\n` +
                  `Previous attempt output:\n${pyStr(response.content)}\n\n` +
                  `Quality feedback: ${feedback}\n\n` +
                  "Please improve your response based on this feedback.";
              } else {
                logger.warning(
                  "SupervisedSequential step %s exhausted retries (best score=%s)",
                  stepNum,
                  pyFixed(bestScore, 2),
                );
                span.setOutput({ success: false, best_score: bestScore, attempts: attempt + 1 });
              }
            } catch (e) {
              logger.error("SupervisedSequential step %s failed: %s", stepNum, e);
              span.setError(pyStr(e));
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
              break;
            }
          }

          // Every retry exhausted with nothing accepted (a score of exactly 0.0 never becomes best).
          if (bestResponse === null) {
            if (cfg.failStrategy === FailStrategy.FAIL_FAST) {
              throw new SequentialWorkflowError(
                `Step ${stepNum} (${agent.name}) produced no valid output`,
                { failedAgent: agent.name, step: stepNum, runId: context.runId },
              );
            }
            currentInput = "Previous step produced no output. Please handle gracefully.";
            return true;
          }
          allResponses.push(bestResponse);
          agentsUsed.push(agent.name);
          const maxChars = cfg.pipelineContextMaxChars;
          const content = bestResponse.content || "";
          pipelineHistory.push(
            `${agent.name}: ${maxChars !== null ? pySlice(content, 0, maxChars) : content}`,
          );
          if (cfg.passFullHistory) {
            const parts = [`Original request: ${o.originalInput}`];
            allResponses.forEach((r, j) => {
              parts.push(
                `Step ${o.startStage + j + 1} (${this.agents[o.startStage + j]?.name}): ${pyStr(r.content)}`,
              );
            });
            currentInput = parts.join("\n\n");
          } else {
            currentInput = bestResponse.content || "";
          }
          return false;
        });
        if (skipped) continue;
      }

      const final =
        allResponses.at(-1) ??
        new AgentResponse({ content: "No agents executed", status: ResponseStatus.ERROR });
      wfSpan.setOutput({
        success: true,
        steps_executed: allResponses.length,
        agents_used: agentsUsed,
        total_tokens: totalUsage.totalTokens,
      });
      return new AgentResponse({
        content: final.content,
        structuredOutput: final.structuredOutput,
        agentName: this.name,
        status: ResponseStatus.SUCCESS,
        usage: totalUsage,
        turnCount: allResponses.reduce((s, r) => s + r.turnCount, 0),
        agentsUsed,
        messages: final.messages,
      });
    });
    result.runId = context.runId;
    return result;
  }

  /**
   * Re-run the pipeline from the stage containing `fromStep`. Earlier stages are not re-run; the
   * resumed stage's input comes from its first step's checkpoint (with `override`).
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = segmentByMarkers(parentTrace);
    const found = stepStage.get(fromStep);
    if (found === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    const stageIdx = Math.max(0, Math.min(found, this.agents.length - 1));
    const newInput = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);

    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, stageIdx);
    context.suppressSessionLog = true;
    try {
      const result = await this.drive(newInput, runner, context, {
        startStage: stageIdx,
        originalInput: parentTrace.userQuery,
      });
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    } finally {
      delete (context.metadata as Record<string, unknown>).pipeline_context;
    }
  }

  /**
   * @internal Ask the supervisor LLM to score the output (0.0-1.0). The score is null when there is
   * none to act on (no client, the call failed, no readable SCORE line); the feedback then says why
   * in fixed words, never the exception text. An empty output is a real verdict: 0.0.
   */
  async scoreOutput(
    stepNum: number,
    agentName: string,
    originalInput: string,
    output: string,
    llmClient: WorkflowLlmClient | null,
  ): Promise<SupervisorScore> {
    if (!pyStrip(output)) return [0.0, "The output was empty.", new TokenUsage()];
    if (!llmClient) return [null, "no supervisor LLM is available", new TokenUsage()];
    const cfg = this.supervisedConfig;
    const prompt =
      `You are a quality supervisor evaluating step ${stepNum} output from agent '${agentName}'.\n\n` +
      `Original task:\n${pySlice(originalInput, 0, 400)}\n\n` +
      `Agent output:\n${pySlice(output, 0, 800)}\n\n` +
      "Score the output on a scale of 0.0 to 1.0:\n" +
      "  0.0–0.4 = poor (missing key content, off-topic, or incomplete)\n" +
      "  0.5–0.6 = acceptable (covers basics but lacks depth)\n" +
      "  0.7–0.9 = good (thorough and relevant)\n" +
      "  1.0     = excellent (comprehensive, precise, well-structured)\n\n" +
      "Reply in this exact format (two lines):\n" +
      "SCORE: <number>\n" +
      "FEEDBACK: <one sentence explaining what is missing or why it passed>";
    try {
      const response = await llmClient.chat([{ role: "user", content: prompt }], {
        config: new LLMConfig({
          model: cfg.supervisorModel || this.model,
          temperature: cfg.supervisorTemperature,
          // The configured cap, else the normal LLM default (DEFAULT_LLM_MAX_TOKENS).
          maxTokens: cfg.supervisorMaxTokens ?? settings.defaultLlmMaxTokens,
        }),
        autoSession: false,
      });
      const usage = usageOf(response.usage);
      let score: number | null = null;
      let feedback = "No feedback provided";
      for (const line of pySplitlines(pyStrip(response.content || ""))) {
        const s = score === null ? SCORE_FIELD.exec(line) : null;
        if (s) {
          score = Math.max(0.0, Math.min(1.0, Number(s[1])));
          continue;
        }
        const f = FEEDBACK_FIELD.exec(line);
        if (f) feedback = pyStrip(f[1] as string);
      }
      if (score === null) return [null, "the supervisor reply had no readable SCORE", usage];
      return [score, feedback, usage];
    } catch (e) {
      const name = (e as Error | null)?.name;
      logger.warning("Supervisor scoring call failed for step %s (%s)", stepNum, name);
      return [null, `the supervisor call failed (${name})`, new TokenUsage()];
    }
  }

  /** @internal The container's LLM client, or null when there is none. */
  getLlm(): WorkflowLlmClient | null {
    try {
      return locateContainer().llmClient as WorkflowLlmClient;
    } catch {
      return null;
    }
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      agents: this.agents.map((a) => a.name),
      supervised_config: this.supervisedConfig.toDict(),
      workflow_type: "supervised_sequential",
    };
  }
}

SupervisedSequentialAgent.prototype.execute = publishActivePolicy(
  SupervisedSequentialAgent.prototype.execute,
);

/** Options of {@link createSupervisedAgent}. */
export interface CreateSupervisedAgentOptions {
  /** Minimum acceptable score, 0.0-1.0 (default 0.7). */
  qualityThreshold?: number;
  /** Max retries per step when below threshold (default 2). */
  maxRetries?: number;
  /** LLM model for quality scoring. */
  supervisorModel?: string | null;
  /** Pass the full accumulated history to each step. */
  passFullHistory?: boolean;
  /** Behaviour when all retries are exhausted (default FAIL_FAST). */
  failStrategy?: FailStrategy;
  memoryAgent?: BaseAgent | null;
}

/** Factory for SupervisedSequentialAgent. */
export function createSupervisedAgent(
  name: string,
  agents: BaseAgent[],
  options: CreateSupervisedAgentOptions = {},
): SupervisedSequentialAgent {
  return new SupervisedSequentialAgent({
    name,
    agents,
    memoryAgent: options.memoryAgent ?? null,
    supervisedConfig: new SupervisedConfig({
      qualityThreshold: options.qualityThreshold ?? 0.7,
      maxRetries: options.maxRetries ?? 2,
      supervisorModel: options.supervisorModel ?? null,
      passFullHistory: options.passFullHistory ?? false,
      failStrategy: options.failStrategy ?? FailStrategy.FAIL_FAST,
    }),
  });
}
