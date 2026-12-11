// workflow-concurrent conformance (02-WP5): fixtures/workflow-concurrent against ParallelAgent,
// ScatterAgent and DAGAgent. The scripted runners and LLM mirror generate_workflow_concurrent.py
// (and generate_workflow.Runner); a sleeping branch honours its AbortSignal on timeout.
import { pyStr, settings } from "@shyftlabs/continuum-core";
import { TraceRecorder } from "@shyftlabs/continuum-trace";
import {
  AgentResponse,
  BaseAgent,
  type FailStrategy,
  type MergeStrategy,
  ParallelConfig,
  RunContext,
  TokenUsage,
} from "../../../packages/agent/src/index.js";
import {
  DAGAgent,
  ParallelAgent,
  ScatterAgent,
  ScatterConfig,
  type WorkflowLlmClient,
  type WorkflowRunner,
} from "../../../packages/agent/src/workflow/index.js";
import { defineArea } from "./cases.js";

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;
type Dict = Record<string, unknown>;

const pyErr = (e: unknown) => ({ error: (e as Error).name, message: pyStr(e) });
const runtimeError = (msg: string) => Object.assign(new Error(msg), { name: "RuntimeError" });
const isDict = (v: unknown): v is Dict => v !== null && typeof v === "object" && !Array.isArray(v);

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

const sleep = (s: number, signal: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, s * 1000);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    });
  });

/** generate_workflow_concurrent.ConcurrentRunner. */
class Runner implements WorkflowRunner {
  calls: Dict[] = [];
  turns: unknown[] = [];
  persisted = 0;
  constructor(
    private replies: unknown[],
    private trace: boolean,
  ) {}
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
  async run(agent: BaseAgent, input: string, o: { context?: RunContext | null } = {}) {
    const ctx = o.context ?? null;
    const n = this.calls.length;
    this.calls.push({
      agent: agent.name,
      input,
      pipeline_context: ctx ? (ctx.metadata?.pipeline_context ?? null) : null,
      suppress: ctx ? ctx.suppressSessionLog : null,
    });
    let reply = n < this.replies.length ? this.replies[n] : `${agent.name} output`;
    if (isDict(reply) && "sleep" in reply) {
      await sleep(reply.sleep as number, ctx?.abortSignal ?? null);
      reply = reply.reply;
    }
    if (isDict(reply)) throw runtimeError(reply.raise as string);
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

/** generate_workflow_concurrent.ScriptLlm. */
class ScriptLlm {
  calls: Dict[] = [];
  constructor(private replies: unknown[]) {}
  async chat(messages: Dict[], o: Any = {}) {
    const n = this.calls.length;
    const c = o.config;
    this.calls.push({
      messages,
      model: c.model,
      temperature: c.temperature,
      max_tokens: c.maxTokens,
      auto_session: o.autoSession ?? true,
    });
    const reply = n < this.replies.length ? this.replies[n] : "merged";
    if (isDict(reply)) throw runtimeError(reply.raise as string);
    return { content: reply };
  }
}
const asClient = (llm: ScriptLlm) => llm as unknown as WorkflowLlmClient;

const agents = (names: string[]) => names.map((name) => new BaseAgent({ name, instructions: "x" }));
const mem = (on: boolean) => (on ? new BaseAgent({ name: "mem", instructions: "x" }) : null);

const makeParallel = (i: Any) =>
  new ParallelAgent({
    name: "par",
    model: "par-model",
    agents: agents(i.agents),
    memoryAgent: mem(i.memory),
    parallelConfig: new ParallelConfig({
      mergeStrategy: i.merge as MergeStrategy,
      failStrategy: i.fail as FailStrategy,
      timeout: i.timeout,
      summaryPrompt: i.summary_prompt,
      summaryModel: i.summary_model,
      summaryTemperature: i.summary_temperature,
    }),
  });

const makeScatter = (i: Any) =>
  new ScatterAgent({
    name: "sc",
    model: "sc-model",
    agents: agents(i.agents),
    inputSlices: i.slices,
    memoryAgent: mem(i.memory),
    scatterConfig: new ScatterConfig({
      mergeStrategy: i.merge as MergeStrategy,
      failStrategy: i.fail as FailStrategy,
      timeout: i.timeout,
      splitModel: i.split_model,
      summaryModel: i.summary_model,
      summaryPrompt: i.summary_prompt,
      splitTemperature: i.split_temperature,
      summaryTemperature: i.summary_temperature,
    }),
  });

type Orchestrator = ParallelAgent | ScatterAgent;

async function execute(make: (i: Any) => Orchestrator, runId: string, i: Any): Promise<unknown> {
  const runner = new Runner(i.replies, i.trace);
  const llm = new ScriptLlm(i.llm);
  const ctx = new RunContext({ runId, sessionId: i.session_id, metadata: {} });
  const live = settings as unknown as Dict;
  const saved = live.defaultLlmModel;
  live.defaultLlmModel = "default-model";
  let res: Dict;
  try {
    res = await capture(async () => {
      const r = await make(i).execute(i.input, runner, ctx, asClient(llm));
      return { ...responseView(r), error: r.error };
    });
  } finally {
    live.defaultLlmModel = saved;
  }
  const extra = runId === "run-p" ? { suppress: ctx.suppressSessionLog } : {};
  return {
    ...res,
    calls: runner.calls,
    turns: runner.turns,
    persisted: runner.persisted,
    llm: llm.calls,
    trace: traceView(ctx.recorder),
    ...extra,
  };
}

async function resume(make: (i: Any) => Orchestrator, forkId: string, i: Any): Promise<unknown> {
  const pctx = new RunContext({ runId: "parent", metadata: {} });
  await make(i).execute(i.input, new Runner(i.replies, true), pctx, asClient(new ScriptLlm([])));
  const parent = (pctx.recorder as TraceRecorder).buildTrace({ finalResponse: "done" });
  const ids = parent.steps.map((s) => s.stepId);
  const fromStep = i.pick >= 0 ? (ids[i.pick % ids.length] as string) : "s999";
  const runner = new Runner(i.resume_replies, true);
  const ctx = new RunContext({ runId: forkId, metadata: {} });
  const res = await capture(async () =>
    responseView(
      await make(i).resumeFrom({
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

/**
 * Virtual clock for DAG stage delays. Python encodes completion order as `slot * 0.05 s` real
 * sleeps; real timers make that order depend on scheduler jitter (a stall on Bun let a 0.1 s root
 * stage finish before a 0 s + 0.05 s chained one). Timers fire by (deadline, registration order),
 * which is what Python's unloaded event loop produces, once all pending microtasks have settled.
 */
class VirtualClock {
  private now = 0;
  private seq = 0;
  private timers: { at: number; seq: number; fire: () => void }[] = [];
  sleep(s: number): Promise<void> {
    return new Promise((fire) => this.timers.push({ at: this.now + s, seq: this.seq++, fire }));
  }
  async drive<T>(p: Promise<T>): Promise<T> {
    let done = false;
    p.then(
      () => (done = true),
      () => (done = true),
    );
    for (;;) {
      await new Promise((r) => setTimeout(r, 0)); // drain every microtask chain first
      if (done) return p;
      // 1e-9 tolerance: 0.05 + 0.1 must tie with 0.15, and a tie goes to the earlier sleeper,
      // as in real time where the chained stage started later.
      this.timers.sort((a, b) => (Math.abs(a.at - b.at) > 1e-9 ? a.at - b.at : a.seq - b.seq));
      const t = this.timers.shift();
      if (t) {
        this.now = t.at;
        t.fire();
      }
    }
  }
}

/** generate_workflow_concurrent.DagRunner: answers stage agent `name` after its delay. */
class DagRunner implements WorkflowRunner {
  inputs = new Map<string, string>();
  turns: unknown[] = [];
  readonly clock = new VirtualClock();
  constructor(private replies: Map<string, [number, unknown]>) {}
  async run(agent: BaseAgent, input: string) {
    this.inputs.set(agent.name, input);
    const [delay, reply] = this.replies.get(agent.name) as [number, unknown];
    await this.clock.sleep(delay);
    if (isDict(reply)) throw runtimeError(reply.raise as string);
    return new AgentResponse({
      content: reply as string,
      agentName: agent.name,
      turnCount: 1,
      usage: new TokenUsage({ promptTokens: 3, completionTokens: 2, totalTokens: 5 }),
    });
  }
  async saveTurn(s: string, u: string, a: string, o: { agent?: BaseAgent | null } = {}) {
    this.turns.push([s, u, a, o.agent ? o.agent.name : null]);
  }
  ensureRecorder(): boolean {
    return false;
  }
  async persistDecisionTrace(): Promise<void> {}
}

async function dag(i: Any): Promise<unknown> {
  const d = new DAGAgent({
    name: i.name,
    mergeStrategy: i.merge as MergeStrategy,
    failStrategy: i.fail as FailStrategy,
    memoryAgent: mem(i.memory),
  });
  const stages = i.stages as { id: string; deps: string[]; delay: number; reply: unknown }[];
  const runner = new DagRunner(new Map(stages.map((s, k) => [`ag${k}`, [s.delay, s.reply]])));
  try {
    stages.forEach((s, k) => {
      d.addStage(s.id, new BaseAgent({ name: `ag${k}`, instructions: "x" }), s.deps);
    });
  } catch (e) {
    if ((e as Error).name !== "ValueError") throw e;
    return { build_error: pyErr(e) };
  }
  if (i.back_edge && stages.length > 1) {
    const first = d._stages.get((stages[0] as { id: string }).id) as { dependsOn: string[] };
    first.dependsOn = [(stages.at(-1) as { id: string }).id];
  }
  const ctx = new RunContext({ runId: "run-d", sessionId: i.session_id, metadata: {} });
  const res = await capture(async () => {
    const r = await runner.clock.drive(d.execute(i.input, runner, ctx));
    return { ...responseView(r), error: r.error };
  });
  return {
    ...res,
    inputs: [...runner.inputs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    turns: runner.turns,
    to_dict_stages: d.toDict().stages,
    suppress: ctx.suppressSessionLog,
  };
}

defineArea("workflow-concurrent", {
  parallel: (i) => execute(makeParallel, "run-p", i),
  "parallel-resume": (i) => resume(makeParallel, "fork-p", i),
  scatter: (i) => execute(makeScatter, "run-s", i),
  "scatter-resume": (i) => resume(makeScatter, "fork-s", i),
  dag,
});
