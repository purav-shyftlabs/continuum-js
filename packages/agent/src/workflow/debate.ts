// Port of continuum/agent/workflow/debate.py: DebateAgent runs a pro and a con agent concurrently
// on the same input, then a judge synthesises both arguments.
import {
  getLogger,
  locateContainer,
  pyLen,
  pySlice,
  pyStr,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { SpanScope } from "@shyftlabs/continuum-observability";
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { AgentConfig, AgentMemoryConfig } from "../config.js";
import { AgentConfigurationError } from "../exceptions.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { TokenUsage } from "../types/usage.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { orDefault, pyError } from "../utils/py-compat.js";
import { DebateConfig } from "./debate-config.js";
import {
  branchOutputsFromTrace,
  branchRecorderContext,
  linkLineage,
  resumedInput,
  segmentByMarkers,
} from "./forkable.js";
import { usageOf } from "./reflection.js";
import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

export { DebateConfig, type DebateConfigInit } from "./debate-config.js";

const logger = getLogger("continuum.agent.workflow.debate");

/** Constructor fields of {@link DebateAgent}. */
export interface DebateAgentInit extends BaseAgentInit {
  proAgent?: BaseAgent | null;
  conAgent?: BaseAgent | null;
  judgeAgent?: BaseAgent | null;
  debateConfig?: DebateConfig;
  /** Agent whose memory_config governs post-execution memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** `[proExcerpt, conExcerpt, usage]` / `[proContent, conContent, usage]`. */
type Sides = [string, string, TokenUsage];

/**
 * Orchestrates a structured debate between two agents, judged by a third. Pro and con run
 * concurrently on the same input; the judge then receives both arguments and synthesises a
 * balanced recommendation. The raw arguments land in `context.metadata.debate_pro/debate_con`.
 *
 * @example
 * const debate = new DebateAgent({ name: "build-vs-buy", proAgent, conAgent, judgeAgent });
 * const result = await runner.run(debate, "Should we build our own auth system?");
 */
export class DebateAgent extends BaseAgent {
  proAgent: BaseAgent;
  conAgent: BaseAgent;
  judgeAgent: BaseAgent;
  debateConfig: DebateConfig;
  memoryAgent: BaseAgent | null;
  /** Debate rounds (one today) and debaters per round: stage = round * debaters + debater. */
  readonly numRounds: number = 1;
  readonly numDebaters: number = 2;

  constructor(init: DebateAgentInit) {
    super(init);
    this.debateConfig = init.debateConfig ?? new DebateConfig();
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (init.proAgent == null || init.conAgent == null || init.judgeAgent == null) {
      throw new AgentConfigurationError(
        "DebateAgent requires pro_agent, con_agent, and judge_agent",
      );
    }
    this.proAgent = init.proAgent;
    this.conAgent = init.conAgent;
    this.judgeAgent = init.judgeAgent;
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /** Flat stage index of the judge (after all debater turns). */
  get judgeStage(): number {
    return this.numRounds * this.numDebaters;
  }

  /** Run the debate: pro + con in parallel, then the judge synthesises. */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<AgentResponse> {
    // Own the one decision trace spanning all debater turns + the judge.
    const created = runner.ensureRecorder(context, this.name, inputText);
    context.suppressSessionLog = true;
    const result = await this.executeInner(inputText, runner, context);
    if (context.sessionId) {
      await runner.saveTurn(context.sessionId, inputText, result.content || "", {
        agent: this.memoryAgent,
      });
    }
    if (created) await runner.persistDecisionTrace(context, result);
    result.runId = context.runId;
    return result;
  }

  private async executeInner(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<AgentResponse> {
    const span = new SpanScope(`workflow.debate.${this.name}`, {
      input: { topic_preview: pySlice(inputText, 0, 400) },
      metadata: {
        workflow_type: "debate",
        pro_agent: this.proAgent.name,
        con_agent: this.conAgent.name,
        judge_agent: this.judgeAgent.name,
      },
    });
    return span.runAsync(async (workflowSpan) => {
      let totalUsage = new TokenUsage();
      const [pro, con, debaterUsage] = await this.runDebaters(inputText, runner, context);
      totalUsage = totalUsage.add(debaterUsage);
      workflowSpan.addMetadata("pro_preview", pySlice(pro, 0, 200));
      workflowSpan.addMetadata("con_preview", pySlice(con, 0, 200));

      const [synthesis, judgeUsage] = await this.runJudge(inputText, pro, con, runner, context);
      totalUsage = totalUsage.add(judgeUsage);

      context.metadata.debate_pro = pro;
      context.metadata.debate_con = con;
      workflowSpan.setOutput({
        success: true,
        synthesis_length: pyLen(synthesis),
        total_tokens: totalUsage.totalTokens,
      });
      return this.response(synthesis, totalUsage);
    });
  }

  private response(synthesis: string, usage: TokenUsage): AgentResponse {
    return new AgentResponse({
      content: synthesis,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage,
      turnCount: 3, // pro + con + judge
      agentsUsed: [this.proAgent.name, this.conAgent.name, this.judgeAgent.name],
    });
  }

  /**
   * Run the debater round (pro + con) concurrently, each into an isolated recorder, then absorb
   * them in debater order (pro = stage 0, con = stage 1) so the merged trace is deterministic.
   */
  async runDebaters(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<Sides> {
    logger.info(
      "DebateAgent '%s': running '%s' and '%s' in parallel",
      this.name,
      this.proAgent.name,
      this.conAgent.name,
    );
    const proStage = 0 * this.numDebaters + 0;
    const conStage = 0 * this.numDebaters + 1;
    const [proCtx, proRec] = branchRecorderContext(context, { index: proStage });
    const [conCtx, conRec] = branchRecorderContext(context, { index: conStage });
    const [proRes, conRes] = await Promise.allSettled([
      runner.run(this.proAgent, inputText, { context: proCtx }),
      runner.run(this.conAgent, inputText, { context: conCtx }),
    ]);

    let totalUsage = new TokenUsage();
    let pro: string;
    if (proRes.status === "rejected") {
      logger.error("DebateAgent: pro_agent failed: %s", proRes.reason);
      pro = `[Pro argument unavailable: ${pyStr(proRes.reason)}]`;
    } else {
      pro = proRes.value.content || "";
      totalUsage = totalUsage.add(proRes.value.usage);
    }
    let con: string;
    if (conRes.status === "rejected") {
      logger.error("DebateAgent: con_agent failed: %s", conRes.reason);
      con = `[Con argument unavailable: ${pyStr(conRes.reason)}]`;
    } else {
      con = conRes.value.content || "";
      totalUsage = totalUsage.add(conRes.value.usage);
    }

    const rec = context.recorder as TraceRecorder | null;
    if (rec != null) {
      const label = (a: BaseAgent): string => `${a.name} (round 0)`;
      const absorb = (r: TraceRecorder | null, stage: number, a: BaseAgent): void => {
        if (r !== null) {
          rec.absorb([...r.trace.steps], { stage, label: label(a), orchestratorName: this.name });
        }
      };
      absorb(proRec, proStage, this.proAgent);
      absorb(conRec, conStage, this.conAgent);
    }
    logger.info(
      "DebateAgent '%s': both sides complete — pro=%s chars, con=%s chars",
      this.name,
      pyLen(pro),
      pyLen(con),
    );
    return [pro, con, totalUsage];
  }

  /** @internal Prepare the excerpts, build the judge prompt and run the judge. */
  async runJudge(
    inputText: string,
    pro: string,
    con: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<[string, TokenUsage]> {
    const [proExcerpt, conExcerpt, usage] = await this.prepareExcerpts(pro, con);
    const judgeInput = this.buildJudgeInput(inputText, proExcerpt, conExcerpt);
    const [synthesis, judgeUsage] = await this.invokeJudge(judgeInput, pro, con, runner, context);
    return [synthesis, usage.add(judgeUsage)];
  }

  /** The judge prompt from the topic and both side excerpts. */
  buildJudgeInput(inputText: string, proExcerpt: string, conExcerpt: string): string {
    return (
      `Topic / Question:\n${inputText}\n\n` +
      `--- Argument FOR (${this.proAgent.name}) ---\n${proExcerpt}\n\n` +
      `--- Argument AGAINST (${this.conAgent.name}) ---\n${conExcerpt}\n\n` +
      "Based on both arguments above, provide a balanced, actionable synthesis."
    );
  }

  /** @internal Run the judge into an isolated recorder and absorb it as the final stage. */
  async invokeJudge(
    judgeInput: string,
    pro: string,
    con: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<[string, TokenUsage]> {
    logger.info("DebateAgent '%s': running judge '%s'", this.name, this.judgeAgent.name);
    let usage = new TokenUsage();
    let synthesis: string;
    const [judgeCtx, judgeRec] = branchRecorderContext(context, { index: this.judgeStage });
    try {
      const res = await runner.run(this.judgeAgent, judgeInput, { context: judgeCtx });
      usage = usage.add(res.usage);
      synthesis = res.content || "";
    } catch (e) {
      logger.error("DebateAgent: judge_agent failed: %s", e);
      synthesis = `Judge synthesis unavailable (${pyStr(e)}).\n\nPro argument:\n${pro}\n\nCon argument:\n${con}`;
    }
    const rec = context.recorder as TraceRecorder | null;
    if (rec != null && judgeRec !== null) {
      rec.absorb([...judgeRec.trace.steps], {
        stage: this.judgeStage,
        label: this.judgeAgent.name,
        orchestratorName: this.name,
      });
    }
    return [synthesis, usage];
  }

  /**
   * Re-run the debate forward from the stage containing `fromStep`. A debater stage re-runs the
   * whole round (both debaters, then the judge) on the edited round input; the judge stage re-runs
   * only the judge, with the debaters' arguments taken from the parent trace.
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, override, runner, context } = o;
    const [stepStage, stageFirst] = segmentByMarkers(parentTrace);
    const stageIdx = stepStage.get(fromStep);
    if (stageIdx === undefined) {
      throw pyError("ValueError", `resume_from: step '${fromStep}' not found in trace`);
    }
    if (stageIdx < 0 || stageIdx > this.judgeStage) {
      throw pyError(
        "ValueError",
        `resume_from: stage ${stageIdx} is out of range for debate (0..${this.judgeStage})`,
      );
    }
    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, stageIdx);
    context.suppressSessionLog = true;

    let totalUsage = new TokenUsage();
    let pro: string;
    let con: string;
    let synthesis: string;
    const input = resumedInput(stageFirst.get(stageIdx), override, parentTrace.userQuery);
    if (stageIdx < this.judgeStage) {
      let debaterUsage: TokenUsage;
      [pro, con, debaterUsage] = await this.runDebaters(input, runner, context);
      totalUsage = totalUsage.add(debaterUsage);
      let judgeUsage: TokenUsage;
      [synthesis, judgeUsage] = await this.runJudge(input, pro, con, runner, context);
      totalUsage = totalUsage.add(judgeUsage);
    } else {
      const outputs = branchOutputsFromTrace(parentTrace);
      pro = outputs.get(0) ?? "";
      con = outputs.get(1) ?? "";
      let judgeUsage: TokenUsage;
      [synthesis, judgeUsage] = await this.invokeJudge(input, pro, con, runner, context);
      totalUsage = totalUsage.add(judgeUsage);
    }
    context.metadata.debate_pro = pro;
    context.metadata.debate_con = con;

    const result = this.response(synthesis, totalUsage);
    result.runId = context.runId;
    if (created) await runner.persistDecisionTrace(context, result);
    return result;
  }

  /**
   * `[proExcerpt, conExcerpt, usage]` for the judge: each side summarises itself when
   * `summariseArguments` is on and it exceeds the limit; otherwise hard truncation applies.
   */
  async prepareExcerpts(pro: string, con: string): Promise<Sides> {
    const cfg = this.debateConfig;
    if (cfg.summariseArguments) {
      const limit = cfg.truncateChars;
      const proNeeds = limit === null || pyLen(pro) > limit;
      const conNeeds = limit === null || pyLen(con) > limit;
      if (!proNeeds && !conNeeds) {
        logger.info(
          "DebateAgent '%s': skipping summarisation — both arguments fit within truncate_chars limit (pro=%s, con=%s, limit=%s)",
          this.name,
          pyLen(pro),
          pyLen(con),
          limit,
        );
      } else {
        const llm = this.getLlm();
        if (llm) {
          const maybe = async (
            content: string,
            stance: string,
            needs: boolean,
          ): Promise<[string, TokenUsage]> =>
            needs ? this.summariseSide(content, stance, llm) : [content, new TokenUsage()];
          const [[proEx, proUsage], [conEx, conUsage]] = await Promise.all([
            maybe(pro, "FOR", proNeeds),
            maybe(con, "AGAINST", conNeeds),
          ]);
          logger.info(
            "DebateAgent '%s': summarised arguments — pro %s→%s chars, con %s→%s chars",
            this.name,
            pyLen(pro),
            pyLen(proEx),
            pyLen(con),
            pyLen(conEx),
          );
          return [proEx, conEx, new TokenUsage().add(proUsage).add(conUsage)];
        }
        logger.warning(
          "DebateAgent: summarise_arguments=True but no LLM client available — falling back to truncation",
        );
      }
    }

    const limit = cfg.truncateChars;
    if (limit === null) return [pro, con, new TokenUsage()];
    const cut = (s: string): string => pySlice(s, 0, limit) + (pyLen(s) > limit ? "…" : "");
    // Lengths only, never the text, so it needs no logContent().
    if (pyLen(pro) > limit || pyLen(con) > limit) {
      logger.info(
        "DebateAgent '%s': judge sees pro %s of %s chars, con %s of %s chars (truncate_chars=%s; summarise_arguments=True keeps each side's conclusion instead of cutting it)",
        this.name,
        Math.min(pyLen(pro), limit),
        pyLen(pro),
        Math.min(pyLen(con), limit),
        pyLen(con),
        limit,
      );
    }
    return [cut(pro), cut(con), new TokenUsage()];
  }

  /** Ask the LLM to compress one side's argument into 3-5 bullet points; the original on error. */
  async summariseSide(
    content: string,
    stance: string,
    llm: WorkflowLlmClient,
  ): Promise<[string, TokenUsage]> {
    const model = this.debateConfig.summariseModel || this.model;
    const prompt =
      `You are summarising an argument that argues ${stance} a position.\n\n` +
      `Argument:\n${content}\n\n` +
      "Compress this into 3-5 bullet points that capture the STRONGEST and most important points. " +
      "Do not add new arguments. Do not editorialize. " +
      "Each bullet should be 2-4 sentences capturing the main point and its supporting evidence.";
    try {
      const response = await llm.chat([{ role: "user", content: prompt }], {
        config: new LLMConfig({
          model,
          temperature: this.debateConfig.summariseTemperature,
          maxTokens: 1000,
        }),
        autoSession: false,
      });
      return [response.content || content, usageOf(response.usage)];
    } catch (e) {
      logger.warning("DebateAgent: argument summarisation failed (%s) — using original", e);
      return [content, new TokenUsage()];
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
      pro_agent: this.proAgent.name,
      con_agent: this.conAgent.name,
      judge_agent: this.judgeAgent.name,
      debate_config: this.debateConfig.toDict(),
      workflow_type: "debate",
    };
  }
}

DebateAgent.prototype.execute = publishActivePolicy(DebateAgent.prototype.execute);

/** Options of {@link createDebateAgent}. */
export interface CreateDebateAgentOptions {
  /** Context prepended to all agent instructions. */
  topicDescription?: string;
  /** Instructions for the agent arguing the FOR position. */
  proStance: string;
  /** Instructions for the agent arguing the AGAINST position. */
  conStance: string;
  /** Instructions for the judge (default: balanced synthesis). */
  judgeInstructions?: string | null;
  /** LLM model for all three agents. */
  model?: string | null;
  summariseArguments?: boolean;
  summariseModel?: string | null;
  truncateChars?: number | null;
}

const DEFAULT_JUDGE_INSTRUCTIONS =
  "You are an impartial judge. You have received two opposing arguments. " +
  "Read both carefully, identify the strongest points on each side, and " +
  "provide a balanced, actionable recommendation. " +
  "Acknowledge trade-offs honestly and tailor your recommendation to the specific context provided.";

/**
 * Factory for DebateAgent: creates the pro, con and judge agents, which share one model, one
 * AgentConfig and one AgentMemoryConfig. `memoryAgent` stays null.
 */
export function createDebateAgent(name: string, options: CreateDebateAgentOptions): DebateAgent {
  const model = options.model || settings.defaultLlmModel;
  const noMemory = new AgentMemoryConfig({ searchMemories: false, storeMemories: false });
  const config = new AgentConfig({ logToSession: false });
  const prefix = options.topicDescription ? `${options.topicDescription}\n\n` : "";
  const sub = (suffix: string, instructions: string): BaseAgent =>
    new BaseAgent({
      name: `${name}-${suffix}`,
      instructions: `${prefix}${instructions}`,
      model,
      config,
      memoryConfig: noMemory,
    });
  return new DebateAgent({
    name,
    model,
    proAgent: sub("pro", options.proStance),
    conAgent: sub("con", options.conStance),
    debateConfig: new DebateConfig({
      summariseArguments: options.summariseArguments ?? false,
      summariseModel: options.summariseModel ?? null,
      truncateChars: orDefault(options.truncateChars, 2000),
    }),
    judgeAgent: sub("judge", options.judgeInstructions || DEFAULT_JUDGE_INSTRUCTIONS),
  });
}
