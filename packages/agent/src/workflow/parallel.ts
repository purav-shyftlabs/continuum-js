// Port of continuum/agent/workflow/parallel.py: ParallelAgent sends the same input to every agent
// concurrently and merges the results (MergeStrategy).
import {
  getLogger,
  locateContainer,
  logContent,
  pyJsonDumps,
  pyRepr,
  pyStr,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { ParallelConfig } from "../config-workflow.js";
import { AgentConfigurationError, ParallelWorkflowError } from "../exceptions.js";
import { FailStrategy, MergeStrategy, ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { TokenUsage } from "../types/usage.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { pyError } from "../utils/py-compat.js";
import { runBranches } from "./branches.js";
import {
  branchOutputsFromTrace,
  branchRecorderContext,
  linkLineage,
  resumedInput,
  segmentByMarkers,
} from "./forkable.js";
import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

const logger = getLogger("continuum.agent.workflow.parallel");

/** Constructor fields of {@link ParallelAgent}. */
export interface ParallelAgentInit extends BaseAgentInit {
  /** Agents to execute in parallel. */
  agents?: BaseAgent[];
  parallelConfig?: ParallelConfig;
  /** Agent whose memory_config governs post-execution memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** `"## {name}\n{content}"` blocks joined by blank lines (Python `_concatenate_results`). */
export function concatenateResults(results: Map<string, AgentResponse>): string {
  return [...results].map(([name, r]) => `## ${name}\n${pyStr(r.content)}`).join("\n\n");
}

/** `json.dumps({name: content}, indent=2)`: insertion order, ASCII-escaped like Python. */
export function structuredResults(results: Map<string, AgentResponse>): string {
  return pyJsonDumps(new Map([...results].map(([n, r]) => [n, r.content])), { indent: 2 });
}

/** `"### {name}\n{content}"` blocks: the outputs section of an LLM merge prompt. */
export function mergeOutputs(results: Map<string, AgentResponse>): string {
  return [...results].map(([name, r]) => `### ${name}\n${pyStr(r.content)}`).join("\n\n");
}

/**
 * `next(iter(results.values()))`. On an empty map Python's StopIteration escapes the coroutine as
 * `RuntimeError("coroutine raised StopIteration")`.
 */
export function firstResult(results: Map<string, AgentResponse>): AgentResponse {
  const first = results.values().next();
  if (first.done) throw pyError("RuntimeError", "coroutine raised StopIteration");
  return first.value;
}

/** Sum of the responses' usage. */
export function totalUsage(responses: Iterable<AgentResponse>): TokenUsage {
  let total = new TokenUsage();
  for (const r of responses) total = total.add(r.usage);
  return total;
}

/**
 * Executes multiple agents concurrently. All agents receive the same input; results are merged by
 * the configured strategy (CONCATENATE, LLM_SUMMARIZE, STRUCTURED, FIRST_SUCCESS).
 *
 * @example
 * const parallel = new ParallelAgent({ name: "parallel-search", agents: [web, db] });
 * const result = await runner.run(parallel, "Find information about X");
 */
export class ParallelAgent extends BaseAgent {
  agents: BaseAgent[];
  parallelConfig: ParallelConfig;
  memoryAgent: BaseAgent | null;

  constructor(init: ParallelAgentInit) {
    super(init);
    this.agents = init.agents ?? [];
    this.parallelConfig = init.parallelConfig ?? new ParallelConfig();
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (this.agents.length === 0) {
      throw new AgentConfigurationError("ParallelAgent requires at least one agent");
    }
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** Execute agents in parallel and return the merged AgentResponse. */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    llmClient: WorkflowLlmClient | null = null,
  ): Promise<AgentResponse> {
    // Own the one decision trace spanning all branches (rooted at this agent).
    const created = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;

    // ORDERED CAPTURE: each branch records into its OWN recorder; merged back in order below.
    const results = new Map<string, AgentResponse | unknown>();
    let branches: Awaited<ReturnType<typeof runBranches>>;
    try {
      branches = await runBranches(
        context,
        this.agents.length,
        this.parallelConfig.timeout,
        (i, c) => this.runAgentSafe(this.agents[i] as BaseAgent, inputText, runner, c),
      );
      branches.forEach(({ outcome }, i) => {
        const name = (this.agents[i] as BaseAgent).name;
        if (!outcome.done) results.set(name, pyError("TimeoutError", "Task timed out"));
        else results.set(name, "value" in outcome ? outcome.value : outcome.error);
      });
    } catch (e) {
      logger.error("Parallel execution failed: %s", e);
      throw new ParallelWorkflowError(`Parallel execution failed: ${pyStr(e)}`, {
        runId: context.runId,
        originalError: e as Error,
      });
    }

    const successful = new Map<string, AgentResponse>();
    const failed = new Map<string, string>();
    for (const [name, r] of results) {
      if (r instanceof AgentResponse) successful.set(name, r);
      else failed.set(name, pyStr(r));
    }

    // Absorb EVERY branch (failed ones too) in agent order so stage indices stay contiguous.
    const parentRec = context.recorder as TraceRecorder | null;
    if (parentRec != null) {
      branches.forEach(({ recorder }, i) => {
        if (recorder === null) return;
        const agent = this.agents[i] as BaseAgent;
        parentRec.absorb([...recorder.trace.steps], {
          stage: i,
          label: agent.name,
          orchestratorName: this.name,
        });
      });
    }

    if (failed.size > 0) {
      const names = [...failed.keys()];
      const fail = this.parallelConfig.failStrategy;
      if (fail === FailStrategy.REQUIRE_ALL) {
        throw new ParallelWorkflowError(`Some agents failed: ${pyRepr(names)}`, {
          failedAgents: names,
          runId: context.runId,
        });
      }
      if (fail === FailStrategy.FAIL_FAST && successful.size === 0) {
        throw new ParallelWorkflowError("All agents failed", {
          failedAgents: names,
          runId: context.runId,
        });
      }
    }

    if (successful.size === 0) {
      return new AgentResponse({
        content: "All parallel agents failed",
        agentName: this.name,
        status: ResponseStatus.ERROR,
        error: [...failed].map(([k, v]) => `${k}: ${v}`).join("; "),
      });
    }

    const merged = await this.mergeResults(successful, inputText, llmClient);

    // The merge is its own stage, so the final answer is visible in the trace.
    const rec = context.recorder as TraceRecorder | null;
    if (rec != null) {
      rec.recordWorkflowStep(this.name, {
        stage: this.agents.length,
        label: "merge",
        agentStack: [this.name],
      });
      rec.recordLlmCall(this.name, 0, {
        output: merged,
        decision: "merge",
        agentStack: [this.name],
      });
    }

    const result = new AgentResponse({
      content: merged,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage: totalUsage(successful.values()),
      agentsUsed: [...successful.keys()],
    });
    result.runId = context.runId;

    if (context.sessionId) {
      await runner.saveTurn(context.sessionId, inputText, merged, { agent: this.memoryAgent });
    }
    if (created) await runner.persistDecisionTrace(context, result);
    return result;
  }

  /**
   * Re-run only the branch that owned `fromStep`, then re-merge. The other branches are not re-run:
   * their cached outputs come from the parent trace.
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = segmentByMarkers(parentTrace);
    const stageIdx = stepStage.get(fromStep);
    if (stageIdx === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    if (stageIdx < 0 || stageIdx >= this.agents.length) {
      throw pyError("ValueError", `resume_from: branch index ${stageIdx} out of range`);
    }
    const branchInput = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);

    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, stageIdx);
    context.suppressSessionLog = true;

    const agent = this.agents[stageIdx] as BaseAgent;
    const [branchCtx, branchRec] = branchRecorderContext(context, { index: stageIdx });
    const rerun = await this.runAgentSafe(agent, branchInput, runner, branchCtx);
    const rec = context.recorder as TraceRecorder | null;
    if (rec != null && branchRec !== null) {
      rec.absorb([...branchRec.trace.steps], {
        stage: stageIdx,
        label: agent.name,
        orchestratorName: this.name,
      });
    }

    const siblings = branchOutputsFromTrace(parentTrace);
    siblings.set(stageIdx, rerun.content || "");

    const mergedInputs = new Map<string, AgentResponse>();
    this.agents.forEach((a, i) => {
      const cached = siblings.get(i);
      if (cached === undefined) return;
      mergedInputs.set(
        a.name,
        i === stageIdx
          ? rerun
          : new AgentResponse({
              content: cached,
              agentName: a.name,
              status: ResponseStatus.SUCCESS,
            }),
      );
    });

    const merged = await this.mergeResults(mergedInputs, branchInput, null);
    const result = new AgentResponse({
      content: merged,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage: totalUsage(mergedInputs.values()),
      agentsUsed: [...mergedInputs.keys()],
    });
    result.runId = context.runId;
    if (created) await runner.persistDecisionTrace(context, result);
    return result;
  }

  private async runAgentSafe(
    agent: BaseAgent,
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<AgentResponse> {
    try {
      return await runner.run(agent, inputText, { context });
    } catch (e) {
      // An abandoned (timed-out) branch is Python's cancelled task: CancelledError is not logged.
      if (!context.abortSignal?.aborted) logger.error("Agent %s failed: %s", agent.name, e);
      throw e;
    }
  }

  /** Merge results from multiple agents (Python `_merge_results`). */
  async mergeResults(
    results: Map<string, AgentResponse>,
    inputText: string,
    llmClient: WorkflowLlmClient | null,
  ): Promise<string> {
    const cfg = this.parallelConfig;
    switch (cfg.mergeStrategy) {
      case MergeStrategy.FIRST_SUCCESS:
        return firstResult(results).content;
      case MergeStrategy.CONCATENATE:
        return concatenateResults(results);
      case MergeStrategy.STRUCTURED:
        return structuredResults(results);
      case MergeStrategy.LLM_SUMMARIZE:
        break;
      default:
        return concatenateResults(results);
    }
    // Not wrapped in try, as in Python: a container failure propagates.
    const client = llmClient ?? (locateContainer().llmClient as WorkflowLlmClient);
    const outputs = mergeOutputs(results);
    const prompt = cfg.summaryPrompt
      ? `${outputs}\n\n${cfg.summaryPrompt}`
      : `Multiple agents were asked to address the following request:

Request: ${inputText}

Here are their responses:

${outputs}

Please synthesize these responses into a single coherent answer that captures the key information from all sources.`;
    // Carries every branch's full output, plus the original request.
    logger.info(
      "===== FINAL PROMPT [%s/merge] =====\n[user] %s\n========================",
      this.name,
      logContent(prompt),
    );
    try {
      const response = await client.chat([{ role: "user", content: prompt }], {
        config: new LLMConfig({
          model: cfg.summaryModel || this.model,
          temperature: cfg.summaryTemperature,
        }),
      });
      return response.content as string; // may be null, as Python's None
    } catch (e) {
      logger.warning("LLM merge failed: %s, falling back to concatenation", e);
      return concatenateResults(results);
    }
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      agents: this.agents.map((a) => a.name),
      parallel_config: this.parallelConfig.toDict(),
      workflow_type: "parallel",
    };
  }
}

ParallelAgent.prototype.execute = publishActivePolicy(ParallelAgent.prototype.execute);

/** Options of {@link createParallelAgent}. */
export interface CreateParallelAgentOptions {
  mergeStrategy?: MergeStrategy;
  failStrategy?: FailStrategy;
  /** Timeout in seconds (default 300). */
  timeout?: number;
  memoryAgent?: BaseAgent | null;
}

/** Factory function to create a parallel agent. */
export function createParallelAgent(
  name: string,
  agents: BaseAgent[],
  options: CreateParallelAgentOptions = {},
): ParallelAgent {
  return new ParallelAgent({
    name,
    agents,
    memoryAgent: options.memoryAgent ?? null,
    parallelConfig: new ParallelConfig({
      mergeStrategy: options.mergeStrategy ?? MergeStrategy.LLM_SUMMARIZE,
      failStrategy: options.failStrategy ?? FailStrategy.CONTINUE_ON_ERROR,
      timeout: options.timeout ?? 300,
    }),
  });
}
