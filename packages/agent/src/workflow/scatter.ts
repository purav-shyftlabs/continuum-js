// Port of continuum/agent/workflow/scatter.py: ScatterAgent splits the input into one slice per
// agent (LLM split, or explicit input_slices), runs the branches concurrently, then gathers and
// merges the results (scatter/gather).
import {
  getLogger,
  locateContainer,
  logContent,
  pyRepr,
  pySlice,
  pyStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { SpanScope } from "@shyftlabs/continuum-observability";
import { StepKind, type TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { AgentConfigurationError, ParallelWorkflowError } from "../exceptions.js";
import { FailStrategy, MergeStrategy, ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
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
import {
  concatenateResults,
  firstResult,
  mergeOutputs,
  structuredResults,
  totalUsage,
} from "./parallel.js";
import { ScatterConfig } from "./scatter-config.js";
import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

export { ScatterConfig, type ScatterConfigInit } from "./scatter-config.js";

const logger = getLogger("continuum.agent.workflow.scatter");

/** Constructor fields of {@link ScatterAgent}. */
export interface ScatterAgentInit extends BaseAgentInit {
  agents?: BaseAgent[];
  scatterConfig?: ScatterConfig;
  /** Explicit slices: bypasses LLM splitting when given. */
  inputSlices?: string[] | null;
  /** Agent whose memory_config governs post-execution memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** Python `s[:100]` for a slice the LLM may have returned as any JSON value. */
function preview(s: unknown): unknown {
  if (typeof s === "string") return pySlice(s, 0, 100);
  if (Array.isArray(s)) return s.slice(0, 100);
  if (s !== null && typeof s === "object") throw pyError("KeyError", "slice(None, 100, None)");
  const type = s == null ? "NoneType" : typeof s === "boolean" ? "bool" : "number";
  const name = type === "number" ? (Number.isInteger(s) ? "int" : "float") : type;
  throw pyError("TypeError", `'${name}' object is not subscriptable`);
}

/**
 * Parallel agent that assigns a different input slice to each branch: the LLM splits the task
 * into N focused sub-tasks (one per agent), or `inputSlices` gives them explicitly.
 *
 * @example
 * const scatter = new ScatterAgent({ name: "market-analysis", agents: [fin, comp, news] });
 * const result = await runner.run(scatter, "Analyse Tesla");
 */
export class ScatterAgent extends BaseAgent {
  agents: BaseAgent[];
  scatterConfig: ScatterConfig;
  inputSlices: string[] | null;
  memoryAgent: BaseAgent | null;

  constructor(init: ScatterAgentInit) {
    super(init);
    this.agents = init.agents ?? [];
    this.scatterConfig = init.scatterConfig ?? new ScatterConfig();
    this.inputSlices = init.inputSlices ?? null;
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (this.agents.length === 0) {
      throw new AgentConfigurationError("ScatterAgent requires at least one agent");
    }
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** Split the input, run the agents concurrently on their slices, gather and merge. */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    llmClient: WorkflowLlmClient | null = null,
  ): Promise<AgentResponse> {
    const client = llmClient ?? this.getLlm();
    // Own the one decision trace spanning the scatter branches and the gather stage.
    const created = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;
    const span = new SpanScope(`workflow.scatter.${this.name}`, {
      input: {
        input_preview: pySlice(inputText, 0, 500),
        agent_count: this.agents.length,
        agents: this.agents.map((a) => a.name),
        explicit_slices: this.inputSlices !== null,
      },
      metadata: { workflow_type: "scatter" },
    });
    const [result, merged] = await span.runAsync(async (workflowSpan) => {
      const slices = await this.getSlices(inputText, client);
      logger.info(
        "ScatterAgent '%s': %s slices for %s agents",
        this.name,
        slices.length,
        this.agents.length,
      );
      workflowSpan.addMetadata("slices_preview", slices.map(preview));

      const [successful, failed] = await this.scatter(slices, runner, context);
      if (failed.size > 0) {
        const names = [...failed.keys()];
        logger.warning("ScatterAgent: failed branches: %s", names);
        const fail = this.scatterConfig.failStrategy;
        if (fail === FailStrategy.REQUIRE_ALL) {
          throw new ParallelWorkflowError(`Some branches failed: ${pyRepr(names)}`, {
            failedAgents: names,
            runId: context.runId,
          });
        }
        if (fail === FailStrategy.FAIL_FAST && successful.size === 0) {
          throw new ParallelWorkflowError("All branches failed", {
            failedAgents: names,
            runId: context.runId,
          });
        }
      }
      if (successful.size === 0) {
        return [
          new AgentResponse({
            content: "All scatter branches failed",
            agentName: this.name,
            status: ResponseStatus.ERROR,
            error: [...failed].map(([k, v]) => `${k}: ${v}`).join("; "),
          }),
          null,
        ] as const;
      }

      const mergedText = await this.gather(successful, inputText, client, context);
      const usage = totalUsage(successful.values());
      workflowSpan.setOutput({
        success: true,
        branches_succeeded: successful.size,
        branches_failed: failed.size,
        total_tokens: usage.totalTokens,
      });
      const res = new AgentResponse({
        content: mergedText,
        agentName: this.name,
        status: ResponseStatus.SUCCESS,
        usage,
        agentsUsed: [...successful.keys()],
      });
      return [res, mergedText] as const;
    });
    // Python returns the all-failed response from inside the span, before save/persist.
    if (merged === null) return result;

    if (context.sessionId) {
      await runner.saveTurn(context.sessionId, inputText, merged, { agent: this.memoryAgent });
    }
    result.runId = context.runId;
    if (created) await runner.persistDecisionTrace(context, result);
    return result;
  }

  /**
   * Run every branch concurrently into its own isolated recorder, then absorb each branch's steps
   * back into the shared trace IN BRANCH ORDER. Returns `[successful, failed]` keyed by agent name.
   */
  private async scatter(
    slices: string[],
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<[Map<string, AgentResponse>, Map<string, string>]> {
    const count = Math.min(this.agents.length, slices.length);
    let branches: Awaited<ReturnType<typeof runBranches>>;
    try {
      branches = await runBranches(context, count, this.scatterConfig.timeout, (i, c) =>
        this.runAgentSafe(this.agents[i] as BaseAgent, slices[i] as string, runner, c),
      );
    } catch (e) {
      throw new ParallelWorkflowError(`Scatter execution failed: ${pyStr(e)}`, {
        runId: context.runId,
        originalError: e as Error,
      });
    }

    const successful = new Map<string, AgentResponse>();
    const failed = new Map<string, string>();
    const parentRec = context.recorder as TraceRecorder | null;
    branches.forEach(({ outcome, recorder }, i) => {
      const agent = this.agents[i] as BaseAgent;
      if (!outcome.done) failed.set(agent.name, "Timed out");
      else if ("value" in outcome) successful.set(agent.name, outcome.value);
      else failed.set(agent.name, pyStr(outcome.error));
      // Ordered capture: merge this branch's isolated trace at stage i.
      if (parentRec != null && recorder !== null) {
        parentRec.absorb([...recorder.trace.steps], {
          stage: i,
          label: agent.name,
          orchestratorName: this.name,
        });
      }
    });
    return [successful, failed];
  }

  /**
   * Merge branch results (the gather stage) and record it at stage `agents.length`: the merge LLM
   * call does not go through `runner.run`, so the marker and output are recorded directly.
   */
  private async gather(
    successful: Map<string, AgentResponse>,
    originalInput: string,
    llmClient: WorkflowLlmClient | null,
    context: RunContext,
  ): Promise<string> {
    const merged = await this.mergeResults(successful, originalInput, llmClient);
    const rec = context.recorder as TraceRecorder | null;
    if (rec != null) {
      rec.recordWorkflowStep(this.name, {
        stage: this.agents.length,
        label: "gather",
        agentStack: [this.name],
      });
      rec.record(StepKind.LLM_CALL, this.name, {
        turn: 0,
        agentStack: [this.name],
        decision: { merge_strategy: this.scatterConfig.mergeStrategy },
        output: merged,
      });
    }
    return merged;
  }

  /**
   * Re-run one scattered branch (or only the gather stage) and re-gather. Sibling outputs come from
   * the parent trace; forking the gather stage (stage `n`) re-merges all cached outputs.
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = segmentByMarkers(parentTrace);
    const stageIdx = stepStage.get(fromStep);
    if (stageIdx === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    const n = this.agents.length;
    const cached = branchOutputsFromTrace(parentTrace);

    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, stageIdx);
    context.suppressSessionLog = true;

    const llmClient = this.getLlm();
    const successful = new Map<string, AgentResponse>();
    this.agents.forEach((agent, i) => {
      const out = cached.get(i);
      if (out !== undefined) {
        successful.set(
          agent.name,
          new AgentResponse({
            content: out,
            agentName: agent.name,
            status: ResponseStatus.SUCCESS,
          }),
        );
      }
    });

    if (stageIdx < n) {
      const agent = this.agents[stageIdx] as BaseAgent;
      const newInput = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);
      const [branchCtx, branchRec] = branchRecorderContext(context, { index: stageIdx });
      const resp = await this.runAgentSafe(agent, newInput, runner, branchCtx);
      successful.set(agent.name, resp);
      const rec = context.recorder as TraceRecorder | null;
      if (rec != null && branchRec !== null) {
        rec.absorb([...branchRec.trace.steps], {
          stage: stageIdx,
          label: agent.name,
          orchestratorName: this.name,
        });
      }
    }

    const merged = await this.gather(successful, parentTrace.userQuery, llmClient, context);
    const result = new AgentResponse({
      content: merged,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage: totalUsage(successful.values()),
      agentsUsed: [...successful.keys()],
    });
    result.runId = context.runId;
    if (created) await runner.persistDecisionTrace(context, result);
    return result;
  }

  /** One input slice per agent: `inputSlices` (padded/truncated), else the LLM split. */
  private async getSlices(
    inputText: string,
    llmClient: WorkflowLlmClient | null,
  ): Promise<string[]> {
    const n = this.agents.length;
    if (this.inputSlices !== null) {
      const slices = [...this.inputSlices];
      while (slices.length < n) slices.push(inputText);
      return slices.slice(0, n);
    }
    if (!llmClient) {
      logger.warning("ScatterAgent: no LLM client — using same input for all branches");
      return Array<string>(n).fill(inputText);
    }
    return this.llmSplit(inputText, llmClient);
  }

  /** Ask the LLM to decompose the task into N focused sub-tasks. */
  private async llmSplit(inputText: string, llmClient: WorkflowLlmClient): Promise<string[]> {
    const n = this.agents.length;
    const agentNames = this.agents.map((a) => a.name);
    const model = this.scatterConfig.splitModel || settings.defaultLlmModel;
    const prompt =
      `Split this task into exactly ${n} short sub-tasks, one per agent.\n\n` +
      `Task: ${inputText}\n\n` +
      `Agents: ${agentNames.join(", ")}\n\n` +
      "Rules:\n" +
      "- Each sub-task is a single sentence\n" +
      "- No overlap — each covers a distinct item or aspect\n" +
      `- Return ONLY a JSON array of ${n} strings\n\n` +
      'Example: ["Sub-task 1", "Sub-task 2", "Sub-task 3"]';
    try {
      const response = await llmClient.chat([{ role: "user", content: prompt }], {
        config: new LLMConfig({
          model,
          temperature: this.scatterConfig.splitTemperature,
          maxTokens: 1200,
        }),
        autoSession: false,
      });
      let content = pyStrip(response.content || "");
      logger.info("ScatterAgent: raw split response: %s", logContent(content));
      if (content.startsWith("```")) {
        content = content.split("```")[1] as string;
        if (content.startsWith("json")) content = content.slice(4);
        content = pyStrip(content);
      }
      const slices: unknown = JSON.parse(content);
      if (!Array.isArray(slices) || slices.length !== n) {
        throw pyError("ValueError", `Expected ${n} slices`);
      }
      logger.info("ScatterAgent: LLM split into %s slices", slices.length);
      slices.forEach((s, i) => {
        logger.debug("  branch %s (%s): %s", i + 1, agentNames[i], logContent(s));
      });
      return slices as string[];
    } catch (e) {
      logger.warning(
        "ScatterAgent: LLM splitting failed (%s: %s) — using same input for all branches",
        (e as Error).name,
        e,
      );
      return Array<string>(n).fill(inputText);
    }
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
      if (!context.abortSignal?.aborted)
        logger.error("Scatter branch '%s' failed: %s", agent.name, e);
      throw e;
    }
  }

  /** Merge branch results by the configured strategy (Python `_merge_results`). */
  async mergeResults(
    results: Map<string, AgentResponse>,
    originalInput: string,
    llmClient: WorkflowLlmClient | null,
  ): Promise<string> {
    const cfg = this.scatterConfig;
    if (cfg.mergeStrategy === MergeStrategy.FIRST_SUCCESS) {
      return firstResult(results).content || "";
    }
    if (cfg.mergeStrategy === MergeStrategy.CONCATENATE) return concatenateResults(results);
    if (cfg.mergeStrategy === MergeStrategy.STRUCTURED) return structuredResults(results);

    // LLM_SUMMARIZE (default)
    const client = llmClient ?? this.getLlm();
    if (client == null) return concatenateResults(results);

    const outputs = mergeOutputs(results);
    const prompt = cfg.summaryPrompt
      ? `${outputs}\n\n${cfg.summaryPrompt}`
      : "Multiple specialist agents worked on different aspects of this task:\n\n" +
        `Original task: ${originalInput}\n\n` +
        `Specialist outputs:\n${outputs}\n\n` +
        "Synthesise these into a single coherent response that integrates all perspectives.";
    // Carries every specialist's full output, plus the original task.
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
        autoSession: false,
      });
      return response.content || "";
    } catch (e) {
      logger.warning("ScatterAgent: LLM merge failed (%s) — concatenating", e);
      return concatenateResults(results);
    }
  }

  /** The container's LLM client, or null when none is available. */
  private getLlm(): WorkflowLlmClient | null {
    try {
      return (locateContainer().llmClient as WorkflowLlmClient | null) ?? null;
    } catch {
      return null;
    }
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      agents: this.agents.map((a) => a.name),
      scatter_config: this.scatterConfig.toDict(),
      input_slices: this.inputSlices,
      workflow_type: "scatter",
    };
  }
}

ScatterAgent.prototype.execute = publishActivePolicy(ScatterAgent.prototype.execute);

/** Options of {@link createScatterAgent}. */
export interface CreateScatterAgentOptions {
  inputSlices?: string[] | null;
  mergeStrategy?: MergeStrategy;
  failStrategy?: FailStrategy;
  splitModel?: string | null;
  /** Overall timeout in seconds (default 300). */
  timeout?: number;
  memoryAgent?: BaseAgent | null;
}

/** Factory for ScatterAgent. */
export function createScatterAgent(
  name: string,
  agents: BaseAgent[],
  options: CreateScatterAgentOptions = {},
): ScatterAgent {
  return new ScatterAgent({
    name,
    agents,
    inputSlices: options.inputSlices ?? null,
    memoryAgent: options.memoryAgent ?? null,
    scatterConfig: new ScatterConfig({
      mergeStrategy: options.mergeStrategy ?? MergeStrategy.LLM_SUMMARIZE,
      failStrategy: options.failStrategy ?? FailStrategy.CONTINUE_ON_ERROR,
      splitModel: options.splitModel ?? null,
      timeout: options.timeout ?? 300,
    }),
  });
}
