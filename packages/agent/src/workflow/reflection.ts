// Port of continuum/agent/workflow/reflection.py: ReflectionAgent runs the inner agent, critiques
// its output with an LLM call (optionally a System One classifier first), and retries with the
// critique as feedback up to `maxReflections` times.
import {
  getLogger,
  locateContainer,
  logContent,
  pyStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { requireBackend } from "@shyftlabs/continuum-system-one";
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { DEFAULT_CRITIQUE_PROMPT, ReflectionConfig } from "../config.js";
import { AgentConfigurationError } from "../exceptions.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { TokenUsage } from "../types/usage.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { pyError } from "../utils/py-compat.js";
import { linkLineage, resumedInput, segmentByMarkers } from "./forkable.js";
import { LEADING_NOISE, WORD_END } from "./py-pattern.js";
import { systemOneApproves } from "./quality-gate.js";
import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

const logger = getLogger("continuum.agent.workflow.reflection");

const PASS_WORD = new RegExp(`^PASS(?:ED)?${WORD_END}`, "iu");

/** An LLM usage block as providers return it (snake_case, Python `LLMResponse.usage`). */
type LlmUsage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };

/** TokenUsage from an LLM reply's usage (zeros when it has none). */
export function usageOf(usage: LlmUsage | null | undefined): TokenUsage {
  if (!usage) return new TokenUsage();
  return new TokenUsage({
    promptTokens: usage.prompt_tokens || 0,
    completionTokens: usage.completion_tokens || 0,
    totalTokens: usage.total_tokens || 0,
  });
}

/**
 * Does a critique reply say PASS, however the model formatted it? The reply must open with the word
 * PASS (or PASSED), in any case, after any markdown emphasis, quote marker or bullet: "PASS",
 * "Pass.", "**PASS**", "PASS - all points covered". Anything else is not a pass.
 */
export function isPassVerdict(verdict: string): boolean {
  return PASS_WORD.test(verdict.replace(LEADING_NOISE, ""));
}

/** A critique outcome: the critique text (null when there is no verdict) and its token usage. */
export interface Critique {
  verdict: string | null;
  usage: TokenUsage;
}

/** Constructor fields of {@link ReflectionAgent}. */
export interface ReflectionAgentInit extends BaseAgentInit {
  /** Inner agent to run and critique. */
  agent?: BaseAgent | null;
  reflectionConfig?: ReflectionConfig;
  /** Agent whose memory_config governs post-execution memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** Arguments of {@link ReflectionAgent.drive} (Python keyword-only arguments). */
export interface ReflectionDriveOptions {
  startAttempt: number;
  originalInput: string;
  llmClient: WorkflowLlmClient | null;
}

/**
 * Workflow agent that self-critiques and retries its inner agent. After each run a separate LLM
 * call evaluates the response; unless it says PASS, the inner agent is re-invoked with the original
 * input plus the previous attempt and the feedback, up to `reflectionConfig.maxReflections` times.
 *
 * @example
 * const reflector = new ReflectionAgent({ name: "reflection-agent", agent: worker });
 * const result = await runner.run(reflector, "Summarise the quarterly report.");
 */
export class ReflectionAgent extends BaseAgent {
  agent: BaseAgent;
  reflectionConfig: ReflectionConfig;
  memoryAgent: BaseAgent | null;

  constructor(init: ReflectionAgentInit) {
    super(init);
    this.reflectionConfig = init.reflectionConfig ?? new ReflectionConfig();
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (init.agent == null) {
      throw new AgentConfigurationError("ReflectionAgent requires an inner agent to execute");
    }
    this.agent = init.agent;
    if (this.reflectionConfig.verdictMode === "system_one_classifier") {
      // Opted in with nothing to answer is an error here, not a silent critic fallback at run time.
      requireBackend(this.reflectionConfig.systemOneBackend, {
        seam: `ReflectionAgent '${this.name}'`,
      });
    }
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** Run the inner agent, critique the output, and retry if needed. */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    llmClient: WorkflowLlmClient | null = null,
  ): Promise<AgentResponse> {
    // Own the one decision trace spanning all attempts; sub-runs share the recorder.
    const created = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;
    const origHist = this.agent.config.sessionHistoryTurns;
    try {
      const result = await this.drive(inputText, runner, context, {
        startAttempt: 0,
        originalInput: inputText,
        llmClient,
      });
      if (context.sessionId && result.status === ResponseStatus.SUCCESS) {
        await runner.saveTurn(context.sessionId, inputText, result.content || "", {
          agent: this.memoryAgent,
        });
      }
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    } finally {
      this.agent.config.sessionHistoryTurns = origHist;
    }
  }

  /**
   * @internal Run attempts `startAttempt..maxReflections` (one generate + critique cycle each) and
   * assemble the result. Refinement inputs are built from `originalInput`, as in a fresh run.
   */
  async drive(
    input: string,
    runner: WorkflowRunner,
    context: RunContext,
    o: ReflectionDriveOptions,
  ): Promise<AgentResponse> {
    const cfg = this.reflectionConfig;
    let totalUsage = new TokenUsage();
    const llmClient = o.llmClient ?? (locateContainer().llmClient as WorkflowLlmClient);
    let currentInput = input;
    let response: AgentResponse | null = null;

    for (let attempt = o.startAttempt; attempt <= cfg.maxReflections; attempt++) {
      logger.info(
        "ReflectionAgent '%s': attempt %s / %s",
        this.name,
        attempt + 1,
        cfg.maxReflections + 1,
      );
      // Decision trace: mark the start of this reflection attempt (0-based stage).
      (context.recorder as TraceRecorder | null)?.recordWorkflowStep(this.name, {
        stage: attempt,
        label: this.agent.name,
        agentStack: [this.name],
      });
      response = await runner.run(this.agent, currentInput, { context });
      totalUsage = totalUsage.add(response.usage);

      // A returned ERROR (e.g. circuit breaker open) is not an answer to critique.
      if (response.status === ResponseStatus.ERROR) {
        const result = new AgentResponse({
          content: response.content,
          agentName: this.name,
          status: ResponseStatus.ERROR,
          error: response.error,
          usage: totalUsage,
          turnCount: response.turnCount,
        });
        result.runId = context.runId;
        return result;
      }
      // History is only needed on the first executed attempt (writes are blocked meanwhile).
      if (attempt === o.startAttempt) this.agent.config.sessionHistoryTurns = 0;
      // On the last allowed attempt, skip the critique and return.
      if (attempt === cfg.maxReflections) break;

      if (cfg.verdictMode === "system_one_classifier") {
        const pPass = await systemOneApproves({
          seam: `ReflectionAgent '${this.name}'`,
          request: o.originalInput,
          draft: response.content || "",
          backend: cfg.systemOneBackend,
          threshold: cfg.systemOnePassThreshold,
          reviewCriteria: this.reviewCriteria(),
        });
        if (pPass !== null) {
          logger.info(
            "ReflectionAgent '%s': passed by the System One classifier on attempt %s (p_pass=%.3f)",
            this.name,
            attempt + 1,
            pPass,
          );
          break;
        }
      }

      const critique = await this.critique(response.content as string, llmClient, o.originalInput);
      totalUsage = totalUsage.add(critique.usage);
      // No verdict (the call failed or came back empty) is not a PASS: the draft is returned
      // unverified and not retried, since a retry would have no feedback to improve on.
      if (critique.verdict === null) {
        logger.warning(
          "ReflectionAgent '%s': critique unavailable on attempt %s; returning the current draft unverified (not treated as PASS)",
          this.name,
          attempt + 1,
        );
        break;
      }
      if (isPassVerdict(critique.verdict)) {
        logger.info("ReflectionAgent '%s': critique passed on attempt %s", this.name, attempt + 1);
        break;
      }
      logger.info(
        "ReflectionAgent '%s': critique says NEEDS IMPROVEMENT — retrying. Reason: %s",
        this.name,
        logContent(critique.verdict),
      );
      currentInput = `${o.originalInput}\n\nPrevious attempt:\n${pyStr(response.content)}\n\nFeedback: ${critique.verdict}`;
    }

    if (response === null) throw pyError("AssertionError", "");
    const result = new AgentResponse({
      content: response.content,
      structuredOutput: response.structuredOutput,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage: totalUsage,
      turnCount: response.turnCount,
    });
    result.runId = context.runId;
    return result;
  }

  /**
   * Re-run reflection from the attempt containing `fromStep`. Earlier attempts are not re-run; the
   * resumed attempt's input comes from its first step's checkpoint (with `override`).
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = segmentByMarkers(parentTrace);
    const found = stepStage.get(fromStep);
    if (found === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    const stageIdx = Math.max(0, Math.min(found, this.reflectionConfig.maxReflections));
    const newInput = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);

    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, stageIdx);
    context.suppressSessionLog = true;
    const origHist = this.agent.config.sessionHistoryTurns;
    try {
      const result = await this.drive(newInput, runner, context, {
        startAttempt: stageIdx,
        originalInput: parentTrace.userQuery,
        llmClient: null,
      });
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    } finally {
      this.agent.config.sessionHistoryTurns = origHist;
    }
  }

  /**
   * @internal A custom critique prompt (e.g. from generateCritiquePrompt) is what "good enough"
   * means for this agent, so the classifier is shown it; the default prompt is only reply format.
   */
  reviewCriteria(): string | null {
    const prompt = this.reflectionConfig.critiquePrompt;
    return prompt === DEFAULT_CRITIQUE_PROMPT ? null : prompt;
  }

  /**
   * @internal Ask the LLM to evaluate the inner agent's response. `request` is the original user
   * request (never a retry's refinement input); without it the messages are draft + prompt only.
   * The verdict is null when the call raised or the reply was empty: "the critic did not answer" is
   * deliberately not a PASS.
   */
  async critique(
    responseContent: string,
    llmClient: WorkflowLlmClient,
    request: string | null = null,
  ): Promise<Critique> {
    const cfg = this.reflectionConfig;
    const model = cfg.reflectionModel || this.agent.model;
    // An explicit reflectionTemperature wins; otherwise inherit the inner agent's (may be null).
    const temperature =
      cfg.reflectionTemperature !== null ? cfg.reflectionTemperature : this.agent.temperature;
    const messages = [
      { role: "user", content: responseContent },
      { role: "user", content: cfg.critiquePrompt },
    ];
    if (request) messages.unshift({ role: "user", content: `The request:\n${request}` });

    logger.info(
      "===== CRITIQUE PROMPT [%s] =====\n%s\n%s\n=========================",
      this.name,
      logContent(responseContent),
      logContent(cfg.critiquePrompt),
    );
    try {
      const llmResponse = await llmClient.chat(messages, {
        config: new LLMConfig({
          model,
          temperature,
          maxTokens:
            cfg.reflectionMaxTokens === null
              ? settings.defaultLlmMaxTokens
              : cfg.reflectionMaxTokens,
        }),
        autoSession: false,
      });
      const usage = usageOf(llmResponse.usage);
      const verdict = pyStrip(llmResponse.content || "");
      if (!verdict) {
        logger.warning("ReflectionAgent '%s': critique reply was empty", this.name);
        return { verdict: null, usage };
      }
      // The outcome is the SDK's own classification, so it prints; the reason is content.
      logger.info(
        "===== CRITIQUE VERDICT [%s] =====\noutcome=%s reason=%s\n=========================",
        this.name,
        isPassVerdict(verdict) ? "PASS" : "NEEDS IMPROVEMENT",
        logContent(verdict),
      );
      return { verdict, usage };
    } catch (e) {
      logger.warning(
        "ReflectionAgent '%s': critique call failed (%s)",
        this.name,
        (e as Error | null)?.name,
      );
      return { verdict: null, usage: new TokenUsage() };
    }
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    const c = this.reflectionConfig;
    return {
      ...super.toDict(),
      agent: this.agent.name,
      reflection_config: {
        critique_prompt: c.critiquePrompt,
        max_reflections: c.maxReflections,
        reflection_model: c.reflectionModel,
        reflection_max_tokens: c.reflectionMaxTokens,
        verdict_mode: c.verdictMode,
        system_one_backend: c.systemOneBackend,
        system_one_pass_threshold: c.systemOnePassThreshold,
      },
      workflow_type: "reflection",
    };
  }
}

ReflectionAgent.prototype.execute = publishActivePolicy(ReflectionAgent.prototype.execute);

/** Options of {@link generateCritiquePrompt}. */
export interface GenerateCritiquePromptOptions {
  /** Model to use (default `settings.defaultLlmModel`). */
  model?: string | null;
  /** Temperature for the generation call; null inherits the default LLM temperature. */
  temperature?: number | null;
  /** Cap for the generation call; null uses the normal LLM default. */
  maxTokens?: number | null;
}

/**
 * Generate a critique prompt tailored to the user's query (for queries from unpredictable domains,
 * where one fixed critique would not cover all cases). Falls back to the default critique prompt.
 */
export async function generateCritiquePrompt(
  userQuery: string,
  llmClient: WorkflowLlmClient,
  options: GenerateCritiquePromptOptions = {},
): Promise<string> {
  const { model = null, temperature = null, maxTokens = null } = options;
  let config = new LLMConfig({
    model: model || settings.defaultLlmModel,
    maxTokens: maxTokens === null ? settings.defaultLlmMaxTokens : maxTokens,
  });
  if (temperature !== null) config = config.withOverrides({ temperature });
  const content =
    `A user asked: '${userQuery}'\n\n` +
    "Write a critique prompt for evaluating a response to this query.\n" +
    "Rules:\n" +
    "- List 3-5 specific, concrete things a complete answer must include\n" +
    "- Each requirement must be checkable (not vague like 'be thorough')\n" +
    "- Start with: Reply ONLY 'PASS' if the response includes ALL of:\n" +
    "- End with: Otherwise reply 'NEEDS IMPROVEMENT: <list what is missing>'\n" +
    "Return only the critique prompt text, nothing else.";
  try {
    const response = await llmClient.chat([{ role: "user", content }], {
      config,
      autoSession: false,
    });
    return pyStrip(response.content || "");
  } catch (e) {
    logger.warning("generate_critique_prompt failed: %s — using default", e);
    return new ReflectionConfig().critiquePrompt;
  }
}

/** Options of {@link createReflectionAgent}. */
export interface CreateReflectionAgentOptions {
  /** Custom critique prompt (overrides the default). */
  critiquePrompt?: string | null;
  /** Maximum number of reflection retries (default 2). */
  maxReflections?: number;
  /** Model for critique calls (defaults to the inner agent's model). */
  reflectionModel?: string | null;
  /** Temperature for critique calls; null inherits the inner agent's. */
  reflectionTemperature?: number | null;
  memoryAgent?: BaseAgent | null;
}

/** Factory function to create a reflection agent. */
export function createReflectionAgent(
  name: string,
  agent: BaseAgent,
  options: CreateReflectionAgentOptions = {},
): ReflectionAgent {
  const config = new ReflectionConfig({
    maxReflections: options.maxReflections ?? 2,
    reflectionModel: options.reflectionModel ?? null,
    reflectionTemperature: options.reflectionTemperature ?? null,
  });
  if (options.critiquePrompt != null) config.critiquePrompt = options.critiquePrompt;
  return new ReflectionAgent({
    name,
    agent,
    reflectionConfig: config,
    memoryAgent: options.memoryAgent ?? null,
  });
}
