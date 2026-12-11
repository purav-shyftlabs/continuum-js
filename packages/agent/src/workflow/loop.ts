// Port of continuum/agent/workflow/loop.py: LoopAgent repeats one agent until a termination
// condition fires (LLM_DECISION, TOOL_CALL, OUTPUT_MATCH, CUSTOM, SYSTEM_ONE_CLASSIFIER).
import {
  getLogger,
  locateContainer,
  logOpts,
  pyFloatRepr,
  pySlice,
  pyStr,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import {
  BinaryQuestion,
  classify,
  requireBackend,
  SystemOneError,
  systemOneDisabled,
} from "@shyftlabs/continuum-system-one";
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { LoopConfig } from "../config-workflow.js";
import { AgentConfigurationError, LoopWorkflowError } from "../exceptions.js";
import { pyTruthy } from "../execution/format.js";
import { ResponseStatus, TerminationType } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { TokenUsage } from "../types/usage.js";
import { type TerminationCondition, TerminationConfig } from "../types/workflow.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { pyError, pyGet } from "../utils/py-compat.js";
import { linkLineage, resumedInput, segmentByMarkers } from "./forkable.js";
import { compilePyRegex, LEADING_NOISE, WORD_END } from "./py-pattern.js";
import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

const logger = getLogger("continuum.agent.workflow.loop");

// The completion check's reply must open with the word COMPLETE (after markdown emphasis, a quote
// marker or bullet); a substring test stopped on "INCOMPLETE" and "NOT COMPLETE".
const COMPLETE_WORD = new RegExp(`^COMPLETE${WORD_END}`, "iu");

// The true-criterion is a statement, so a local NLI backend has something a premise can entail.
const COMPLETE_QUESTION = new BinaryQuestion({
  instructions:
    "Judging by `latest_output`, is the task described in `task` complete, " +
    "so that no further iteration is needed?",
  true_criteria: "The latest output fully completes the task.",
  false_criteria: "The latest output is unfinished or needs more work.",
});

/** One entry of the loop's iteration history (Python dict keys). */
export interface LoopIteration {
  iteration: number;
  input: string;
  output: string;
}

/** Constructor fields of {@link LoopAgent}. */
export interface LoopAgentInit extends BaseAgentInit {
  /** Agent to execute repeatedly. */
  agent?: BaseAgent | null;
  termination?: TerminationConfig;
  loopConfig?: LoopConfig;
  /** Agent whose memory_config governs post-execution memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** Arguments of {@link LoopAgent.drive} (Python keyword-only arguments). */
export interface LoopDriveOptions {
  startIteration: number;
  originalInput: string;
  llmClient: WorkflowLlmClient | null;
}

/**
 * Repeatedly executes an agent until termination: the LLM decides (LLM_DECISION), a tool is called
 * (TOOL_CALL), the output matches a pattern (OUTPUT_MATCH), a custom function says so (CUSTOM), or
 * a System One classifier finds the task complete (SYSTEM_ONE_CLASSIFIER).
 *
 * @example
 * const loop = new LoopAgent({ name: "iterative-refiner", agent: refiner,
 *   termination: new TerminationConfig({ type: TerminationType.LLM_DECISION, maxIterations: 5 }) });
 * const result = await runner.run(loop, "Draft: The quick brown fox...");
 */
export class LoopAgent extends BaseAgent {
  agent: BaseAgent;
  termination: TerminationConfig;
  loopConfig: LoopConfig;
  memoryAgent: BaseAgent | null;

  constructor(init: LoopAgentInit) {
    super(init);
    this.termination = init.termination ?? new TerminationConfig();
    this.loopConfig = init.loopConfig ?? new LoopConfig();
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (init.agent == null) {
      throw new AgentConfigurationError("LoopAgent requires an agent to execute");
    }
    this.agent = init.agent;
    if (this.termination.type === TerminationType.SYSTEM_ONE_CLASSIFIER) {
      // Opted in with nothing to answer is an error here, not a silent LLM fallback at run time.
      requireBackend(this.termination.systemOneBackend, { seam: `LoopAgent '${this.name}'` });
    }
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** Execute the agent in a loop until termination; `llmClient` serves the termination checks. */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    llmClient: WorkflowLlmClient | null = null,
  ): Promise<AgentResponse> {
    // Own the one decision trace spanning all iterations (rooted at this loop).
    const created = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;
    const origHist = this.agent.config.sessionHistoryTurns;
    try {
      const result = await this.drive(inputText, runner, context, {
        startIteration: 0,
        originalInput: inputText,
        llmClient,
      });
      if (context.sessionId && result.turnCount && result.status === ResponseStatus.SUCCESS) {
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
   * @internal Run iterations `startIteration..max` and assemble the result. `startIteration` is the
   * 0-based index to begin at: 0 for a fresh run, `k` when resuming a fork from iteration `k`.
   */
  async drive(
    input: string,
    runner: WorkflowRunner,
    context: RunContext,
    o: LoopDriveOptions,
  ): Promise<AgentResponse> {
    const max = this.termination.maxIterations;
    let currentInput = input;
    let iteration = o.startIteration;
    const allResponses: AgentResponse[] = [];
    let totalUsage = new TokenUsage();
    const history: LoopIteration[] = [];
    let terminated = false;

    while (iteration < max) {
      iteration += 1;
      logger.info(
        "Loop iteration %s/%s",
        iteration,
        max,
        logOpts({ extra: { run_id: context.runId, iteration } }),
      );
      // Decision trace: mark the start of this iteration (0-based stage).
      (context.recorder as TraceRecorder | null)?.recordWorkflowStep(this.name, {
        stage: iteration - 1,
        label: this.agent.name,
        agentStack: [this.name],
      });
      try {
        const response = await runner.run(this.agent, currentInput, { context });
        // A returned ERROR (e.g. circuit breaker open) is a failed iteration, not an answer.
        if (response.status === ResponseStatus.ERROR) {
          throw pyError("RuntimeError", response.error || response.content || "iteration failed");
        }
        allResponses.push(response);
        totalUsage = totalUsage.add(response.usage);
        // History is only needed on the first executed iteration (writes are blocked meanwhile).
        if (iteration === o.startIteration + 1) this.agent.config.sessionHistoryTurns = 0;
        history.push({
          iteration,
          input: pySlice(currentInput, 0, 500),
          output: pySlice(response.content || "", 0, 500),
        });
        const shouldTerminate = await this.checkTermination(
          response,
          iteration,
          history,
          o.llmClient,
          o.originalInput,
        );
        if (shouldTerminate) {
          logger.info("Loop terminated at iteration %s", iteration);
          terminated = true;
          break;
        }
        currentInput = this.buildNextInput(o.originalInput, response.content, iteration);
      } catch (e) {
        logger.error("Loop iteration %s failed: %s", iteration, e);
        throw new LoopWorkflowError(`Iteration ${iteration} failed: ${pyStr(e)}`, {
          iteration,
          runId: context.runId,
          originalError: e as Error,
        });
      }
    }
    if (!terminated && iteration >= max) {
      logger.warning("Loop reached max iterations (%s)", max);
    }

    const final =
      allResponses.at(-1) ??
      new AgentResponse({ content: "No iterations completed", status: ResponseStatus.ERROR });
    const result = new AgentResponse({
      content: final.content,
      structuredOutput: final.structuredOutput,
      agentName: this.name,
      status: allResponses.length > 0 ? ResponseStatus.SUCCESS : ResponseStatus.ERROR,
      usage: totalUsage,
      turnCount: iteration,
      messages: final.messages,
    });
    result.runId = context.runId;
    return result;
  }

  /**
   * Re-run the loop from the iteration containing `fromStep`. Earlier iterations are not re-run;
   * the resumed iteration's input comes from its first step's checkpoint (with `override`).
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = segmentByMarkers(parentTrace);
    const found = stepStage.get(fromStep);
    if (found === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    const stageIdx = Math.max(0, Math.min(found, this.termination.maxIterations - 1));
    const newInput = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);

    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, stageIdx);
    context.suppressSessionLog = true;
    const origHist = this.agent.config.sessionHistoryTurns;
    try {
      const result = await this.drive(newInput, runner, context, {
        startIteration: stageIdx,
        originalInput: parentTrace.userQuery,
        llmClient: null,
      });
      if (created) await runner.persistDecisionTrace(context, result);
      return result;
    } finally {
      this.agent.config.sessionHistoryTurns = origHist;
    }
  }

  /** @internal Should the loop stop after `response`? */
  async checkTermination(
    response: AgentResponse,
    _iteration: number,
    history: LoopIteration[],
    llmClient: WorkflowLlmClient | null,
    originalInput: string | null = null,
  ): Promise<boolean> {
    const t = this.termination;
    if (t.type === TerminationType.SYSTEM_ONE_CLASSIFIER) {
      if (systemOneDisabled()) {
        logger.info("Loop termination decided_by=legacy (SYSTEM_ONE_DISABLED) for '%s'", this.name);
        return this.llmTerminationCheck(response, history, llmClient, originalInput);
      }
      try {
        return await this.systemOneTerminationCheck(response, originalInput);
      } catch (e) {
        if (!(e instanceof SystemOneError)) throw e;
        logger.warning(
          "System One termination check failed for '%s' (%s); using the LLM check",
          this.name,
          e.name,
        );
        return this.llmTerminationCheck(response, history, llmClient, originalInput);
      }
    }
    if (t.type === TerminationType.LLM_DECISION) {
      return this.llmTerminationCheck(response, history, llmClient, originalInput);
    }
    if (t.type === TerminationType.TOOL_CALL) {
      for (const tc of response.toolCalls ?? []) {
        // Python: tc.get("function", {}).get("name", ""); a null/non-dict function raises AttributeError.
        const fn = pyGet(tc as Record<string, unknown>, "function", {});
        if (fn === null || typeof fn !== "object") {
          const type = fn === null ? "NoneType" : typeof fn === "string" ? "str" : typeof fn;
          throw pyError("AttributeError", `'${type}' object has no attribute 'get'`);
        }
        if (pyGet(fn as Record<string, unknown>, "name", "") === t.toolName) return true;
      }
      return false;
    }
    if (t.type === TerminationType.OUTPUT_MATCH) {
      return t.pattern ? compilePyRegex(t.pattern).test(response.content || "") : false;
    }
    if (t.type === TerminationType.CUSTOM) {
      const c: TerminationCondition | null = t.condition;
      if (typeof c === "function") {
        return pyTruthy(
          c(response.content as string, history as unknown as Record<string, unknown>[]),
        );
      }
      return false;
    }
    return false;
  }

  /** @internal Stop when P(complete) reaches `termination.systemOneThreshold`. */
  async systemOneTerminationCheck(
    response: AgentResponse,
    originalInput: string | null,
  ): Promise<boolean> {
    const state = { task: originalInput || "", latest_output: response.content || "" };
    const resp = await classify(
      state,
      { complete: COMPLETE_QUESTION },
      { spec: this.termination.systemOneBackend },
    );
    const pComplete = resp.binary("complete").probability;
    const done = pComplete >= this.termination.systemOneThreshold;
    logger.info(
      "Loop termination decided_by=system_one backend=%s p_complete=%.3f threshold=%s -> %s",
      resp.provenance.backend,
      pComplete,
      pyFloatRepr(this.termination.systemOneThreshold),
      done ? "stop" : "continue",
    );
    return done;
  }

  /**
   * @internal Ask the LLM whether the task is complete. `originalInput` is the user's request:
   * without it "is the task complete?" has nothing to be complete against.
   */
  async llmTerminationCheck(
    response: AgentResponse,
    history: Pick<LoopIteration, "iteration" | "output">[],
    llmClient: WorkflowLlmClient | null,
    originalInput: string | null = null,
  ): Promise<boolean> {
    const client = llmClient ?? (locateContainer().llmClient as WorkflowLlmClient);
    const historyText = history
      .slice(-3)
      .map((h) => `Iteration ${h.iteration}: ${pySlice(h.output, 0, 200)}...`)
      .join("\n");
    const taskText = originalInput ? `Original task:\n${originalInput}\n\n` : "";
    // Python slices `response.content` outside its try, so a None content raises out of the check.
    if (response.content == null) {
      throw pyError("TypeError", "'NoneType' object is not subscriptable");
    }
    const prompt = `${this.termination.decisionPrompt}

${taskText}Recent iterations:
${historyText}

Current output:
${pySlice(response.content, 0, 500)}

Is the task complete? Respond with exactly 'COMPLETE' or 'CONTINUE':`;
    try {
      const t = this.termination;
      const llmResponse = await client.chat([{ role: "user", content: prompt }], {
        config: new LLMConfig({
          model: this.agent.model,
          temperature: t.decisionTemperature,
          maxTokens:
            t.decisionMaxTokens === null ? settings.defaultLlmMaxTokens : t.decisionMaxTokens,
        }),
      });
      const reply = (llmResponse.content || "").replace(LEADING_NOISE, "");
      return COMPLETE_WORD.test(reply);
    } catch (e) {
      logger.warning("LLM termination check failed: %s", e);
      return false;
    }
  }

  /** @internal The input of the next iteration. */
  buildNextInput(originalInput: string, lastOutput: string | null, iteration: number): string {
    return `Original task: ${originalInput}

Previous output (iteration ${iteration}):
${pyStr(lastOutput)}

Please continue improving or refining the output. If the task is complete, indicate completion.`;
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      agent: this.agent.name,
      termination: { type: this.termination.type, max_iterations: this.termination.maxIterations },
      loop_config: this.loopConfig.toDict(),
      workflow_type: "loop",
    };
  }
}

LoopAgent.prototype.execute = publishActivePolicy(LoopAgent.prototype.execute);

/** Options of {@link createLoopAgent}. */
export interface CreateLoopAgentOptions {
  /** How to determine when to stop (default LLM_DECISION). */
  terminationType?: TerminationType;
  /** Maximum number of iterations (default 10). */
  maxIterations?: number;
  /** Custom prompt for the LLM decision. */
  terminationPrompt?: string | null;
  /** Tool name for TOOL_CALL termination. */
  terminationTool?: string | null;
  /** Pattern (Python regex syntax) for OUTPUT_MATCH termination. */
  terminationPattern?: string | null;
  /** Function for CUSTOM termination. */
  terminationCondition?: TerminationCondition | null;
  memoryAgent?: BaseAgent | null;
}

/** Factory function to create a loop agent. */
export function createLoopAgent(
  name: string,
  agent: BaseAgent,
  options: CreateLoopAgentOptions = {},
): LoopAgent {
  const termination = new TerminationConfig({
    type: options.terminationType ?? TerminationType.LLM_DECISION,
    maxIterations: options.maxIterations ?? 10,
  });
  if (options.terminationPrompt) termination.decisionPrompt = options.terminationPrompt;
  if (options.terminationTool) termination.toolName = options.terminationTool;
  if (options.terminationPattern) termination.pattern = options.terminationPattern;
  if (options.terminationCondition) termination.condition = options.terminationCondition;
  return new LoopAgent({ name, agent, termination, memoryAgent: options.memoryAgent ?? null });
}
