// Ported from playground/decision-trace-timetravel/agents.py: the month-end close (local/glassbox)
// expressed across all 9 multi-agent patterns (+ handoff).
//
// Universal lever: the materiality threshold. Every topology's verdict is computed by the
// deterministic `compute_consolidation(threshold)` tool, so lowering the threshold past $2M
// deterministically flips CONTROL_ISSUE → CLEAN in every mode, regardless of LLM phrasing. Each
// builder places that threshold at a forkable point so a rewind both flips the result and (where
// the topology has an upstream) replays earlier work from cache.
//
//   sequential  ingest→reconcile→variance→intercompany→consolidate→report
//   supervised  intake→variance→decide, each step supervisor-scored
//   planning    plan → {facts, variance, decide}
//   loop        close-officer ↻ refines until DECISION
//   reflection  drafter → critique (does suspense balance?) → revise
//   parallel    materiality-decider ‖ intercompany-analyst → relay
//   scatter     close facets ‖ → gather
//   router      route to strict($1M) vs lenient($5M) close
//   debate      "materially fine" vs "D1 is material" → judge computes
//   handoff     triage → close-officer → controller (final, computes)
//
// Lever placement per mode (where a fork edits the threshold):
//   sequential/supervised/planning: the Variance stage input (an upstream stage emits
//     MATERIALITY_THRESHOLD_USD=<n>) → fork mid-pipeline = flip + savings.
//   loop/reflection: the iteration/attempt input carries the line.
//   parallel/scatter: the materiality branch input → fork one branch, re-merge cached siblings.
//   router: re-route strict/lenient.
//   debate: the judge's input threshold.
//   handoff: the get_materiality_policy tool result (single-agent resume honors set_tool_result).
import {
  BaseAgent,
  createLoopAgent,
  createPlannerAgent,
  createReflectionAgent,
  createScatterAgent,
  createSupervisedAgent,
  Handoff,
  MergeStrategy,
  ParallelAgent,
  ParallelConfig,
  Route,
  RouterAgent,
  RouterConfig,
  SequentialAgent,
  SequentialConfig,
  TerminationType,
} from "@shyftlabs/continuum-agent";
import { DebateAgent } from "@shyftlabs/continuum-agent/workflow";
import type { ToolExecutor } from "@shyftlabs/continuum-tools";
import {
  agent,
  CFG,
  compactCloseStages,
  DECIDE_TAIL,
  fullCloseStages,
  GET_THRESHOLD,
  MEM,
  selectTools,
  type Tools,
} from "./stages.ts";

/** `[entry agent/orchestrator, every concrete agent to register on the runner]`. */
export type Built = [BaseAgent, BaseAgent[]];
export type Builder = (tools: Tools, te: ToolExecutor | null, model: string) => Built;

const DECIDER_TOOLS = ["get_materiality_policy", "assess_materiality", "compute_consolidation"];
const ASSESS_THEN_COMPUTE =
  "Call assess_materiality(threshold_usd=n) then compute_consolidation(threshold_usd=n). ";

/** 1 · Sequential (local/glassbox, reused verbatim). */
export const buildSequential: Builder = (tools, te, model) => {
  const stages = fullCloseStages("seq", tools, te, model);
  const sequentialConfig = new SequentialConfig({ pipelineContextMaxChars: null });
  return [
    new SequentialAgent({ name: "close-sequential", agents: stages, sequentialConfig }),
    stages,
  ];
};

/** 2 · Supervised (compact close, each step supervisor-scored). */
export const buildSupervised: Builder = (tools, te, model) => {
  const stages = compactCloseStages("sup", tools, te, model);
  const sup = createSupervisedAgent("close-supervised", stages, {
    qualityThreshold: 0.6,
    maxRetries: 1,
    supervisorModel: model,
  });
  return [sup, stages];
};

/** 3 · Planning (plan the close, execute the steps). */
export const buildPlanning: Builder = (tools, te, model) => {
  const stages = compactCloseStages("plan", tools, te, model);
  const planner = createPlannerAgent("close-planner", {
    agents: stages,
    instructions:
      "Decompose the month-end close into ordered steps: intake the close data " +
      "and threshold, assess materiality, then consolidate and decide. Assign each step to the " +
      "appropriate agent by name.",
    maxSteps: 5,
    planningModel: model,
  });
  return [planner, stages];
};

/** 4 · Loop (one close-officer iterates until it emits a DECISION). */
export const buildLoop: Builder = (tools, te, model) => {
  const officer = agent(
    "loop-close-officer",
    "You run a month-end close, refining your judgement each turn.\n" +
      GET_THRESHOLD +
      ASSESS_THEN_COMPUTE +
      "Narrate, then end with EXACTLY:\n" +
      DECIDE_TAIL,
    tools,
    te,
    model,
    DECIDER_TOOLS,
  );
  const loop = createLoopAgent("close-loop", officer, {
    terminationType: TerminationType.OUTPUT_MATCH,
    terminationPattern: String.raw`DECISION:\s*(CLEAN|CONTROL_ISSUE)`,
    maxIterations: 3,
  });
  return [loop, [officer]];
};

/** 5 · Reflection (draft the close, critique whether it balances, revise). */
export const buildReflection: Builder = (tools, te, model) => {
  const drafter = agent(
    "refl-drafter",
    "Draft the month-end close verdict.\n" +
      GET_THRESHOLD +
      "Call assess_materiality(threshold_usd=n) then compute_consolidation(threshold_usd=n), " +
      "then end with EXACTLY:\n" +
      DECIDE_TAIL,
    tools,
    te,
    model,
    DECIDER_TOOLS,
  );
  const refl = createReflectionAgent("close-reflection", drafter, {
    // ReflectionAgent stops when the critique reply starts with 'PASS' (else it forces a revise).
    // Speak that protocol explicitly, or a correct draft is needlessly revised, and the revise
    // can drop the STATUS=/DECISION: verdict.
    critiquePrompt:
      "You are reviewing a month-end close verdict. Reply with EXACTLY the word " +
      "'PASS' (nothing before it) if ALL hold: the reported suspense balance " +
      "matches compute_consolidation, the CLEAN/CONTROL_ISSUE verdict correctly " +
      "reflects whether suspense nets to zero, and the reply ends with the " +
      "STATUS= and DECISION: lines. Otherwise reply 'NEEDS IMPROVEMENT: <what to " +
      "fix>'. If you ask for changes, the reviser MUST re-call assess_materiality " +
      "and compute_consolidation and end with the STATUS=/DECISION: lines.",
    maxReflections: 1,
    reflectionModel: model,
  });
  return [refl, [drafter]];
};

/** The verdict-owning branch of parallel/scatter. */
const materialityDecider = (name: string, tools: Tools, te: ToolExecutor | null, model: string) =>
  agent(
    name,
    "You own the close verdict.\n" +
      GET_THRESHOLD +
      ASSESS_THEN_COMPUTE +
      "End with EXACTLY:\n" +
      DECIDE_TAIL,
    tools,
    te,
    model,
    DECIDER_TOOLS,
  );

/** 6 · Parallel (materiality decider ‖ intercompany analyst → relay). */
export const buildParallel: Builder = (tools, te, model) => {
  const decider = materialityDecider("par-materiality", tools, te, model);
  const ic = agent(
    "par-intercompany",
    "Call get_intercompany and summarize the intercompany eliminations in one paragraph " +
      "(context only; not the verdict).",
    tools,
    te,
    model,
    ["get_intercompany"],
  );
  const par = new ParallelAgent({
    name: "close-parallel",
    agents: [decider, ic],
    model,
    parallelConfig: new ParallelConfig({
      mergeStrategy: MergeStrategy.LLM_SUMMARIZE,
      summaryPrompt:
        "The materiality decider's analysis ends with a 'STATUS=<...>' line and " +
        "a 'DECISION: ...' line. Copy THOSE TWO LINES EXACTLY as your final two lines — do not " +
        "invent, change, or guess the verdict. Add one sentence of intercompany context before " +
        "them.",
      summaryModel: model,
    }),
    memoryConfig: MEM,
    config: CFG,
  });
  return [par, [decider, ic]];
};

/** 7 · Scatter (close facets in parallel → gather). */
export const buildScatter: Builder = (tools, te, model) => {
  const decider = materialityDecider("scat-materiality", tools, te, model);
  const ic = agent(
    "scat-intercompany",
    "Call get_intercompany and report the eliminations in one paragraph (context).",
    tools,
    te,
    model,
    ["get_intercompany"],
  );
  const sc = createScatterAgent("close-scatter", [decider, ic], {
    mergeStrategy: MergeStrategy.LLM_SUMMARIZE,
    splitModel: model,
  });
  sc.model = model; // the gather step calls the LLM directly and needs a model
  // Preserve the verdict through the gather (mirrors buildParallel): the materiality branch ends
  // with 'STATUS=<...>' / 'DECISION: ...' lines; the merge MUST copy them verbatim.
  sc.scatterConfig.summaryModel = model;
  sc.scatterConfig.summaryPrompt =
    "One branch (the materiality decider) ends with a 'STATUS=<...>' line and a " +
    "'DECISION: ...' line. Copy THOSE TWO LINES EXACTLY as your final two lines — do " +
    "not invent, change, or guess the verdict. Add one sentence of intercompany " +
    "context before them.";
  return [sc, [decider, ic]];
};

/** 8 · Router (route to a strict or lenient close, deterministic per route). */
export const buildRouter: Builder = (tools, te, model) => {
  const strict = agent(
    "strict-close",
    "You run a STRICT close at a $1,000,000 materiality threshold. Call " +
      "compute_consolidation(threshold_usd=1000000) and report. End with EXACTLY:\n" +
      DECIDE_TAIL,
    tools,
    te,
    model,
    ["compute_consolidation"],
  );
  const lenient = agent(
    "lenient-close",
    "You run a LENIENT close at the firm's $5,000,000 materiality threshold. Call " +
      "compute_consolidation(threshold_usd=5000000) and report. End with EXACTLY:\n" +
      DECIDE_TAIL,
    tools,
    te,
    model,
    ["compute_consolidation"],
  );
  const router = new RouterAgent({
    name: "close-router",
    routes: [
      new Route({
        agentName: "lenient-close",
        description: "standard firm policy close",
        condition: "lenient",
      }),
      new Route({
        agentName: "strict-close",
        description: "strict conservative SOX close",
        condition: "strict",
      }),
    ],
    fallbackAgentName: "lenient-close",
    routerConfig: new RouterConfig({ routingStrategy: "hybrid" }),
    model,
  });
  return [router, [strict, lenient]];
};

/** 9 · Debate (advocate CLEAN vs CONTROL_ISSUE; judge computes deterministically). */
export const buildDebate: Builder = (tools, te, model) => {
  const pro = agent(
    "close-debate-pro",
    "You argue the close is materially FINE under the firm's $5M threshold " +
      "(small items are immaterial). 2-3 sentences.",
    tools,
    te,
    model,
  );
  const con = agent(
    "close-debate-con",
    "You argue the close has a CONTROL ISSUE: the $2M D1 misstatement affects the " +
      "balance and must not be waived. 2-3 sentences.",
    tools,
    te,
    model,
  );
  const judge = agent(
    "close-debate-judge",
    "You are the judge — the deterministic books decide, not rhetoric.\n" +
      GET_THRESHOLD +
      "Call compute_consolidation(threshold_usd=n) and end with EXACTLY:\n" +
      DECIDE_TAIL,
    tools,
    te,
    model,
    ["compute_consolidation"],
  );
  const debate = new DebateAgent({
    name: "close-debate",
    proAgent: pro,
    conAgent: con,
    judgeAgent: judge,
  });
  return [debate, [pro, con, judge]];
};

/** 10 · Handoff (triage → officer → controller; the controller computes the verdict). */
export const buildHandoff: Builder = (tools, te, model) => {
  // GET_THRESHOLD like every other decider: without it the controller was observed (Python, live)
  // computing with D1's own $2M instead of the policy's $5M and inverting the verdict.
  const controller = agent(
    "ho-controller",
    "You are the controller and make the FINAL close call.\n" +
      GET_THRESHOLD +
      "Call compute_consolidation(threshold_usd=n) -- the policy's integer n, " +
      "never a discrepancy amount from the close data.\n" +
      "Then decide. End with EXACTLY:\n" +
      DECIDE_TAIL,
    tools,
    te,
    model,
    ["get_materiality_policy", "compute_consolidation"],
  );
  const officer = new BaseAgent({
    name: "ho-close-officer",
    instructions:
      "You are a close-intake officer. You do NOT decide — the controller does. " +
      "One tool per turn:\n1. Call get_close_data.\n2. Then immediately call " +
      "handoff_to_ho-controller. Never write a text answer.",
    model,
    tools: selectTools(tools, new Set(["get_close_data"])),
    toolExecutor: te,
    handoffs: [
      new Handoff({
        targetAgent: "ho-controller",
        description: "Escalate for the final call.",
        returnToParent: false,
      }),
    ],
    memoryConfig: MEM,
    config: CFG,
  });
  const triage = new BaseAgent({
    name: "ho-triage",
    instructions: "Every request is a month-end close — immediately hand off to ho-close-officer.",
    model,
    handoffs: [
      new Handoff({
        targetAgent: "ho-close-officer",
        description: "Route to the officer.",
        returnToParent: false,
      }),
    ],
    memoryConfig: MEM,
    config: CFG,
  });
  return [triage, [triage, officer, controller]];
};

export const BUILDERS: Record<string, Builder> = {
  sequential: buildSequential,
  supervised: buildSupervised,
  planning: buildPlanning,
  loop: buildLoop,
  reflection: buildReflection,
  parallel: buildParallel,
  scatter: buildScatter,
  router: buildRouter,
  debate: buildDebate,
  handoff: buildHandoff,
};
