// workflow conformance (02-WP4): fixtures/workflow against @shyftlabs/continuum-agent's workflow foundation
// (forkable helpers, quality gate), SequentialAgent, RouterAgent and the smart-layer facade. The
// scripted runner and LLM mirror generate_workflow.py's Runner and Llm exactly.
import { type IContainer, pyStr, setContainerLocator, settings } from "@shyftlabs/continuum-core";
import {
  clearClassifierCache,
  SystemOneBackendError,
  SystemOneCapabilities,
  type SystemOneClassifier,
  SystemOneRawResult,
} from "@shyftlabs/continuum-system-one";
import { DecisionTrace, TraceRecorder } from "@shyftlabs/continuum-trace";
import {
  AgentResponse,
  BaseAgent,
  type FailStrategy,
  Route,
  RouterConfig,
  RunContext,
  SequentialConfig,
  TokenUsage,
} from "../../../packages/agent/src/index.js";
import {
  type ProductTier,
  runModelTierTurn,
  streamModelTierTurn,
} from "../../../packages/agent/src/smart-layer/index.js";
import {
  branchOutputsFromTrace,
  RouterAgent,
  resumedInput,
  SequentialAgent,
  segmentByMarkers,
  systemOneApproves,
  validateGateSettings,
  type WorkflowRunner,
} from "../../../packages/agent/src/workflow/index.js";
import { defineArea } from "./cases.js";

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;
type Dict = Record<string, unknown>;

/** Python errors keep their class name in `name`; the runner compares it as `pyName`. */
const pyErr = (e: unknown) => ({ error: (e as Error).name, message: pyStr(e) });
/** Python `RuntimeError(msg)`. */
const runtimeError = (msg: string) => Object.assign(new Error(msg), { name: "RuntimeError" });

async function capture(fn: () => Promise<unknown>): Promise<Dict> {
  try {
    return { value: await fn() };
  } catch (e) {
    return { error: pyErr(e) };
  }
}

const dropVolatile = (d: Dict): Dict => {
  const { started_at: _s, span_id: _p, ...rest } = d;
  return rest;
};

function traceView(rec: unknown): Dict | null {
  if (rec == null) return null;
  const t = (rec as TraceRecorder).trace;
  return {
    run_id: t.runId,
    root_agent: t.rootAgent,
    user_query: t.userQuery,
    parent_run_id: t.parentRunId,
    forked_from_step: t.forkedFromStep,
    edit: t.edit,
    handoff_chain: t.handoffChain,
    steps: t.steps.map((s) => dropVolatile(s.toDict())),
  };
}

const responseView = (r: AgentResponse): Dict => ({
  content: r.content,
  agent_name: r.agentName,
  status: r.status,
  run_id: r.runId,
  turn_count: r.turnCount,
  agents_used: r.agentsUsed,
  usage: [r.usage.promptTokens, r.usage.completionTokens, r.usage.totalTokens],
});

/** generate_workflow.Runner. */
class Runner implements WorkflowRunner {
  calls: Dict[] = [];
  turns: unknown[] = [];
  persisted = 0;
  registry: Map<string, BaseAgent>;
  constructor(
    private replies: unknown[],
    private trace: boolean,
    agents: BaseAgent[] = [],
    readonly llmClient: unknown = null,
  ) {
    this.registry = new Map(agents.map((a) => [a.name, a]));
  }
  ensureRecorder(context: RunContext, root: string, query = ""): boolean {
    if (!this.trace || context.recorder != null) return false;
    context.recorder = new TraceRecorder(context.runId, root, query, { checkpoint: true });
    return true;
  }
  async persistDecisionTrace(): Promise<void> {
    this.persisted += 1;
  }
  async saveTurn(s: string, u: string, a: string, o: { agent?: BaseAgent | null } = {}) {
    this.turns.push([s, u, a, o.agent ? o.agent.name : null]);
  }
  getAgent(name: string): BaseAgent | null {
    return this.registry.get(name) ?? null;
  }
  async run(agent: BaseAgent, input: string, o: { context?: RunContext | null } = {}) {
    const ctx = o.context ?? null;
    const n = this.calls.length;
    this.calls.push({
      agent: agent.name,
      input,
      pipeline_context: ctx ? (ctx.metadata?.pipeline_context ?? null) : null,
      suppress: ctx ? ctx.suppressSessionLog : null,
    });
    const reply = n < this.replies.length ? this.replies[n] : `${agent.name} output`;
    if (reply !== null && typeof reply === "object")
      throw runtimeError((reply as Dict).raise as string);
    const resp = new AgentResponse({
      content: reply as string,
      agentName: agent.name,
      turnCount: 1,
      usage: new TokenUsage({ promptTokens: 3, completionTokens: 2, totalTokens: 5 }),
    });
    (ctx?.recorder as TraceRecorder | null | undefined)?.recordLlmCall(agent.name, 1, {
      output: resp.content || "",
      decision: "final_answer",
      agentStack: [agent.name],
      messagesSnapshot: [{ role: "user", content: input }],
    });
    return resp;
  }
}

/** generate_workflow.Llm (plus the model-tier classifier branch). */
class Llm {
  calls: Dict[] = [];
  chunks: string[] = [];
  classifier: string | null = null;
  constructor(private reply: unknown) {}
  async chat(messages: Dict[], o: Any = {}) {
    const c = o.config;
    if (this.classifier !== null && c.jsonMode) {
      this.calls.push({
        classifier: true,
        model: c.model,
        temperature: c.temperature,
        max_tokens: c.maxTokens,
        auto_session: o.autoSession ?? true,
      });
      return { content: this.classifier };
    }
    this.calls.push({
      messages,
      model: c.model,
      temperature: c.temperature,
      max_tokens: c.maxTokens,
      auto_session: o.autoSession ?? true,
      priority: o.priority ?? null,
    });
    if (this.reply !== null && typeof this.reply === "object") {
      throw runtimeError((this.reply as Dict).raise as string);
    }
    return { content: this.reply as string };
  }
  async *chatStream(messages: Dict[], o: Any = {}) {
    const c = o.config;
    this.calls.push({
      messages,
      model: c.model,
      temperature: c.temperature,
      max_tokens: c.maxTokens,
      stream: true,
    });
    for (const content of this.chunks) yield { content };
  }
}

function forkable(i: Any): unknown {
  const trace = DecisionTrace.fromDict(structuredClone(i.trace));
  const [stepStage, stageFirst] = segmentByMarkers(trace);
  return {
    step_stage: [...stepStage],
    stage_first: [...stageFirst].map(([k, v]) => [k, v.stepId]),
    branch_outputs: [...branchOutputsFromTrace(trace)],
    resumed: i.stages.map((s: number) => resumedInput(stageFirst.get(s), i.override, "fallback")),
  };
}

/** A System One backend answering P(pass) = p; p null means the backend is down. */
function scripted(p: number | null, states: unknown[]): SystemOneClassifier {
  return {
    name: "fake",
    model: "gate-1",
    capabilities: new SystemOneCapabilities({
      question_types: ["binary"],
      max_questions: null,
      structured_state: true,
      egress: "local",
      calibrated: false,
    }),
    async classify(state, questions) {
      states.push(state);
      if (p === null) throw new SystemOneBackendError("down", { backend: "fake" });
      const ids = Object.keys(questions);
      return new SystemOneRawResult({
        distributions: Object.fromEntries(ids.map((q) => [q, { true: p, false: 1 - p }])),
        raw_confidence: {},
        model: "gate-1",
        usage: {},
      });
    },
  } as SystemOneClassifier;
}

async function qualityGate(i: Any): Promise<unknown> {
  const states: unknown[] = [];
  const backend = scripted(i.p, states);
  const live = settings as unknown as Dict;
  const saved = [live.systemOneBackend, live.systemOneDisabled];
  live.systemOneBackend = null;
  live.systemOneDisabled = i.disabled;
  clearClassifierCache();
  setContainerLocator(
    () =>
      ({
        systemOneClassifier: backend,
        hasSystemOneClassifier: () => true,
      }) as unknown as IContainer,
  );
  try {
    const p = await systemOneApproves({
      seam: "gate",
      request: i.request,
      draft: i.draft,
      backend: null,
      threshold: i.threshold,
      reviewCriteria: i.review_criteria,
    });
    return { p, states };
  } finally {
    [live.systemOneBackend, live.systemOneDisabled] = saved;
    setContainerLocator(null);
    clearClassifierCache();
  }
}

const pipeline = (i: Any) =>
  new SequentialAgent({
    name: "pipe",
    agents: i.agents.map((a: string) => new BaseAgent({ name: a, instructions: "x" })),
    memoryAgent: i.memory ? new BaseAgent({ name: "mem", instructions: "x" }) : null,
    sequentialConfig: new SequentialConfig({
      passFullHistory: i.full,
      failStrategy: i.fail as FailStrategy,
      pipelineContextMaxChars: i.max_chars,
    }),
  });

async function sequential(i: Any): Promise<unknown> {
  const runner = new Runner(i.replies, i.trace);
  const ctx = new RunContext({
    runId: "run-1",
    sessionId: i.session_id,
    metadata: { ...i.metadata },
  });
  const res = await capture(async () =>
    responseView(await pipeline(i).execute(i.input, runner, ctx)),
  );
  return {
    ...res,
    calls: runner.calls,
    turns: runner.turns,
    persisted: runner.persisted,
    trace: traceView(ctx.recorder),
    metadata: ctx.metadata,
    suppress: ctx.suppressSessionLog,
  };
}

async function sequentialResume(i: Any): Promise<unknown> {
  const pctx = new RunContext({ runId: "parent", sessionId: null, metadata: {} });
  await pipeline(i).execute(i.input, new Runner(i.replies, true), pctx);
  const parent = (pctx.recorder as TraceRecorder).buildTrace({ finalResponse: "done" });
  const ids = parent.steps.map((s) => s.stepId);
  const fromStep = ids.length && i.pick >= 0 ? (ids[i.pick % ids.length] as string) : "s999";
  const runner = new Runner(i.resume_replies, true);
  const ctx = new RunContext({ runId: "fork-1", metadata: {} });
  const res = await capture(async () =>
    responseView(
      await pipeline(i).resumeFrom({
        parentTrace: parent,
        fromStep,
        override: i.override,
        runner,
        context: ctx,
      }),
    ),
  );
  return {
    ...res,
    parent: parent.steps.map((s) => dropVolatile(s.toDict())),
    from_step: fromStep,
    calls: runner.calls,
    trace: traceView(ctx.recorder),
  };
}

const condition = (spec: Any) =>
  spec === null || typeof spec === "string" ? spec : (text: string) => text.includes(spec.contains);

function makeRouter(i: Any): RouterAgent {
  return new RouterAgent({
    name: "triage",
    routes: i.routes.map(
      (x: Any) =>
        new Route({
          agentName: x.name,
          description: x.description,
          condition: condition(x.condition),
          priority: x.priority,
          dispatchPriority: x.dispatch,
        }),
    ),
    fallbackAgentName: i.fallback,
    instructions: i.instructions,
    customRouter: i.custom !== null ? () => i.custom.returns : null,
    model: "router-model",
    routerConfig: new RouterConfig({
      routingStrategy: i.strategy,
      routingModel: i.routing_model,
      routingTemperature: i.routing_temperature,
      routingMaxTokens: i.routing_max_tokens,
    }),
  });
}

const registered = (i: Any) =>
  i.registered.map((n: string) => new BaseAgent({ name: n, instructions: "x" }));

async function router(i: Any): Promise<unknown> {
  const llm = new Llm(i.llm_reply);
  const runner = new Runner(i.replies, i.trace, registered(i), llm);
  const ctx = i.context ? new RunContext({ runId: "run-r", metadata: {} }) : null;
  const res = await capture(async () =>
    responseView(await makeRouter(i).execute(i.input, runner, ctx)),
  );
  return {
    ...res,
    calls: runner.calls,
    llm: llm.calls,
    priority: ctx ? ctx.priority : null,
    trace: ctx ? traceView(ctx.recorder) : null,
    persisted: runner.persisted,
    instructions: makeRouter(i).instructions,
  };
}

async function routerResume(i: Any): Promise<unknown> {
  const parent = new DecisionTrace({ runId: "parent", rootAgent: "triage", userQuery: i.input });
  const runner = new Runner(i.replies, true, registered(i), new Llm(i.llm_reply));
  const ctx = new RunContext({ runId: "fork-r", metadata: {} });
  const res = await capture(async () =>
    responseView(
      await makeRouter(i).resumeFrom({
        parentTrace: parent,
        fromStep: "s1",
        override: i.override,
        runner,
        context: ctx,
      }),
    ),
  );
  return { ...res, calls: runner.calls, trace: traceView(ctx.recorder), priority: ctx.priority };
}

const noTimings = (r: Dict | null) => {
  if (r === null) return null;
  const { timings_ms: _t, ...rest } = r;
  return rest;
};

async function modelTier(i: Any): Promise<unknown> {
  const llm = new Llm(i.fallback);
  llm.chunks = i.chunks;
  llm.classifier = i.classifier;
  const agent = new RouterAgent({
    name: "tier",
    instructions: i.instructions,
    model: "m",
    routerConfig: new RouterConfig({
      routingStrategy: "model_tier",
      tierClassifier: i.config.tier_classifier,
      tierClassifierHeuristicShortcut: i.config.tier_classifier_heuristic_shortcut,
      tierForceCompletionModel: i.config.tier_force_completion_model,
      tierBalancedModel: i.config.tier_balanced_model,
      tierCompletionMaxTokens: i.config.tier_completion_max_tokens,
    }),
  });
  const live = settings as unknown as Dict;
  const saved = live.defaultLlmModel;
  live.defaultLlmModel = "default-model";
  const o = { userText: i.text, forcedTier: i.forced as ProductTier | null };
  const res = await capture(async () => {
    if (i.stream) {
      const out: Dict[] = [];
      for await (const y of streamModelTierTurn(agent, llm as never, o)) {
        out.push({ kind: y.kind, text: y.text, routing: noTimings(y.routing) });
      }
      return out;
    }
    const r = await runModelTierTurn(agent, llm as never, o);
    return {
      content: r.content,
      routing: noTimings(r.routing),
      timings: Object.keys(r.routing.timings_ms as Dict).sort(),
    };
  });
  live.defaultLlmModel = saved;
  return { ...res, llm: llm.calls };
}

defineArea("workflow", {
  forkable,
  "gate-settings": (i) => {
    try {
      return validateGateSettings(i.mode, i.threshold) ?? null;
    } catch (e) {
      throw Object.assign(e as Error, { pyName: (e as Error).name });
    }
  },
  "quality-gate": qualityGate,
  sequential,
  "sequential-resume": sequentialResume,
  router,
  "router-resume": routerResume,
  "model-tier": modelTier,
});
