// workflow-iterative conformance (02-WP6): fixtures/workflow-iterative against LoopAgent,
// ReflectionAgent and SupervisedSequentialAgent. The scripted runner, LLM and container mirror
// generate_workflow_iterative.py (IterRunner, SeqLlm, Env) exactly.
import { type IContainer, pyStr, setContainerLocator, settings } from "@shyftlabs/continuum-core";
import {
  clearClassifierCache,
  SystemOneBackendError,
  SystemOneCapabilities,
  type SystemOneClassifier,
  SystemOneRawResult,
} from "@shyftlabs/continuum-system-one";
import { TraceRecorder } from "@shyftlabs/continuum-trace";
import {
  AgentResponse,
  BaseAgent,
  type FailStrategy,
  ReflectionConfig,
  ResponseStatus,
  RunContext,
  TerminationConfig,
  type TerminationType,
  TokenUsage,
} from "../../../packages/agent/src/index.js";
import {
  isPassVerdict,
  LoopAgent,
  ReflectionAgent,
  SupervisedConfig,
  SupervisedSequentialAgent,
  type WorkflowLlmClient,
  type WorkflowRunner,
} from "../../../packages/agent/src/workflow/index.js";
import { compilePyRegex, pySplitlines } from "../../../packages/agent/src/workflow/py-pattern.js";
import { defineArea } from "./cases.js";

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;
type Dict = Record<string, unknown>;

const pyErr = (e: unknown) => ({ error: (e as Error).name, message: pyStr(e) });
const runtimeError = (msg: string) => Object.assign(new Error(msg), { name: "RuntimeError" });
const isDict = (v: unknown): v is Dict => v !== null && typeof v === "object";
/** The generator's tool_function: null stays null, "" has no name, any other name is the name. */
const toolFunction = (tool: unknown): Dict | null =>
  tool === null ? null : tool === "" ? { arguments: "{}" } : { name: tool, arguments: "{}" };

async function capture(fn: () => Promise<unknown>): Promise<Dict> {
  try {
    return { value: await fn() };
  } catch (e) {
    return { error: pyErr(e) };
  }
}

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
    steps: t.steps.map((s) => {
      const { started_at: _s, span_id: _p, ...rest } = s.toDict();
      return rest;
    }),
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

/** generate_workflow.Runner + generate_workflow_iterative.IterRunner. */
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
    const reply = n < this.replies.length ? this.replies[n] : `${agent.name} output`;
    if (isDict(reply) && "error" in reply) {
      return new AgentResponse({
        content: reply.content as string,
        agentName: agent.name,
        status: ResponseStatus.ERROR,
        error: reply.error as string,
        turnCount: 0,
      });
    }
    if (isDict(reply) && "tool" in reply) {
      return new AgentResponse({
        content: reply.content as string,
        agentName: agent.name,
        turnCount: 1,
        toolCalls: [{ id: "t", function: toolFunction(reply.tool) }],
      });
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

/** generate_workflow_iterative.SeqLlm. */
class SeqLlm {
  calls: Dict[] = [];
  constructor(private replies: unknown[]) {}
  async chat(messages: Dict[], o: Any = {}) {
    const c = o.config;
    this.calls.push({
      messages,
      model: c.model,
      temperature: c.temperature,
      max_tokens: c.maxTokens,
      auto_session: o.autoSession ?? true,
    });
    const n = this.calls.length - 1;
    const reply = n < this.replies.length ? this.replies[n] : "PASS";
    if (isDict(reply) && "raise" in reply) throw runtimeError(reply.raise as string);
    if (isDict(reply)) {
      const [p, cmp, t] = reply.usage as number[];
      return {
        content: reply.content,
        usage: { prompt_tokens: p, completion_tokens: cmp, total_tokens: t },
      };
    }
    return { content: reply, usage: null };
  }
}
const asLlm = (l: SeqLlm) => l as unknown as WorkflowLlmClient;

/** generate_workflow.Scripted: a System One backend answering P(true) = p; null is down. */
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

/** generate_workflow_iterative.Env: container + settings for one case, restored after `fn`. */
async function withEnv<T>(i: Any, llm: SeqLlm, fn: (states: unknown[]) => Promise<T>): Promise<T> {
  const states: unknown[] = [];
  const backend = i.s1 ? scripted(i.p ?? null, states) : null;
  const live = settings as unknown as Dict;
  const saved = [live.systemOneBackend, live.systemOneDisabled];
  live.systemOneBackend = null;
  live.systemOneDisabled = i.disabled ?? false;
  clearClassifierCache();
  setContainerLocator(
    () =>
      ({
        llmClient: llm,
        systemOneClassifier: backend,
        hasSystemOneClassifier: () => backend !== null,
      }) as unknown as IContainer,
  );
  try {
    return await fn(states);
  } finally {
    [live.systemOneBackend, live.systemOneDisabled] = saved;
    setContainerLocator(null);
    clearClassifierCache();
  }
}

const worker = (name: string, i: Any) =>
  new BaseAgent({
    name,
    instructions: "x",
    model: i.model ?? "worker-model",
    temperature: i.temperature === undefined ? 0.7 : i.temperature,
  });
const mem = (i: Any) => (i.memory ? new BaseAgent({ name: "mem", instructions: "x" }) : null);
const ctxOf = (i: Any) =>
  new RunContext({ runId: "run-1", sessionId: i.session_id ?? null, metadata: {} });

function outcome(
  res: Dict,
  runner: Runner,
  llm: SeqLlm,
  states: unknown[],
  ctx: RunContext,
  extra: Dict = {},
): Dict {
  if ("value" in res) res.value = responseView(res.value as AgentResponse);
  return {
    ...res,
    calls: runner.calls,
    llm: llm.calls,
    turns: runner.turns,
    persisted: runner.persisted,
    trace: traceView(ctx.recorder),
    states,
    suppress: ctx.suppressSessionLog,
    ...extra,
  };
}

async function verdicts(i: Any): Promise<unknown> {
  const loop = new LoopAgent({ name: "l", agent: new BaseAgent({ name: "w", instructions: "x" }) });
  const sup = new SupervisedSequentialAgent({
    name: "s",
    agents: [new BaseAgent({ name: "w", instructions: "x" })],
  });
  const out: Dict[] = [];
  for (const reply of i.replies as string[]) {
    const done = await loop.llmTerminationCheck(
      new AgentResponse({ content: "x" }),
      [],
      asLlm(new SeqLlm([reply])),
    );
    const [score, feedback] = await sup.scoreOutput(1, "w", "t", "o", asLlm(new SeqLlm([reply])));
    out.push({ pass: isPassVerdict(reply), complete: done, score, feedback });
  }
  return out;
}

function makeLoop(i: Any): LoopAgent {
  const t = i.termination;
  const word = t.contains;
  const condition =
    word == null
      ? null
      : (output: string | null, history: unknown[]) =>
          (output || "").includes(word) || history.length >= 3;
  const term = new TerminationConfig({
    type: t.type as TerminationType,
    maxIterations: t.max_iterations,
    toolName: t.tool_name,
    pattern: t.pattern,
    condition: condition as never,
    decisionMaxTokens: t.decision_max_tokens,
    decisionTemperature: t.decision_temperature,
    systemOneThreshold: t.system_one_threshold,
  });
  if (t.decision_prompt !== null) term.decisionPrompt = t.decision_prompt;
  return new LoopAgent({
    name: "loop",
    agent: worker(i.agent, i),
    termination: term,
    memoryAgent: mem(i),
  });
}

function makeReflection(i: Any): ReflectionAgent {
  const cfg = new ReflectionConfig({
    maxReflections: i.max_reflections,
    reflectionModel: i.reflection_model,
    reflectionTemperature: i.reflection_temperature,
    reflectionMaxTokens: i.reflection_max_tokens,
    verdictMode: i.verdict_mode,
    systemOnePassThreshold: i.threshold,
  });
  if (i.critique_prompt !== null) cfg.critiquePrompt = i.critique_prompt;
  return new ReflectionAgent({
    name: "reflector",
    agent: worker(i.agent, i),
    reflectionConfig: cfg,
    memoryAgent: mem(i),
  });
}

function makeSupervised(i: Any): SupervisedSequentialAgent {
  return new SupervisedSequentialAgent({
    name: "sup",
    agents: i.agents.map((a: string) => worker(a, i)),
    model: "sup-model",
    memoryAgent: mem(i),
    supervisedConfig: new SupervisedConfig({
      qualityThreshold: i.quality_threshold,
      maxRetries: i.max_retries,
      supervisorModel: i.supervisor_model,
      supervisorTemperature: i.supervisor_temperature,
      supervisorMaxTokens: i.supervisor_max_tokens,
      passFullHistory: i.full,
      failStrategy: i.fail as FailStrategy,
      pipelineContextMaxChars: i.max_chars,
      verdictMode: i.verdict_mode,
      systemOnePassThreshold: i.threshold,
    }),
  });
}

/** loop / reflection execute with an optional explicit LLM client. */
function executeWith(make: (i: Any) => LoopAgent | ReflectionAgent) {
  return (i: Any) => {
    const llm = new SeqLlm(i.llm_replies);
    const runner = new Runner(i.replies, i.trace);
    const ctx = ctxOf(i);
    return withEnv(i, llm, async (states) => {
      let agent: LoopAgent | ReflectionAgent;
      try {
        agent = make(i);
      } catch (e) {
        return { error: pyErr(e) };
      }
      const res = await capture(() =>
        agent.execute(i.input, runner, ctx, i.pass_llm ? asLlm(llm) : null),
      );
      return outcome(res, runner, llm, states, ctx, {
        hist: agent.agent.config.sessionHistoryTurns,
      });
    });
  };
}

async function supervised(i: Any): Promise<unknown> {
  const llm = new SeqLlm(i.llm_replies);
  const runner = new Runner(i.replies, i.trace);
  const ctx = ctxOf(i);
  return withEnv(i, llm, async (states) => {
    let agent: SupervisedSequentialAgent;
    try {
      agent = makeSupervised(i);
    } catch (e) {
      return { error: pyErr(e) };
    }
    agent.getLlm = () => (i.has_llm ? asLlm(llm) : null);
    const res = await capture(() => agent.execute(i.input, runner, ctx));
    return outcome(res, runner, llm, states, ctx, { metadata: ctx.metadata });
  });
}

/** generate_workflow_iterative.resume: record a parent run, then fork it from a picked step. */
function resume(make: (i: Any) => LoopAgent | ReflectionAgent | SupervisedSequentialAgent) {
  return (i: Any) => {
    const llm = new SeqLlm(i.llm_replies);
    return withEnv(i, llm, async (states) => {
      const pctx = new RunContext({ runId: "parent", metadata: {} });
      try {
        await make(i).execute(i.input, new Runner(i.replies, true), pctx, asLlm(llm) as never);
      } catch {
        // a failed parent still has a trace to fork from
      }
      const parent = (pctx.recorder as TraceRecorder).buildTrace({ finalResponse: "done" });
      const ids = parent.steps.map((s) => s.stepId);
      const fromStep = ids.length && i.pick >= 0 ? (ids[i.pick % ids.length] as string) : "s999";
      llm.calls.length = 0;
      states.length = 0;
      const runner = new Runner(i.resume_replies, true);
      const ctx = new RunContext({ runId: "fork-1", metadata: {} });
      const agent = make(i);
      const res = await capture(() =>
        agent.resumeFrom({
          parentTrace: parent,
          fromStep,
          override: i.override,
          runner,
          context: ctx,
        }),
      );
      return outcome(res, runner, llm, states, ctx, { from_step: fromStep });
    });
  };
}

defineArea("workflow-iterative", {
  verdicts,
  regex: (i) => ({
    search: (i.patterns as string[]).map((p) =>
      (i.subjects as string[]).map((s) => compilePyRegex(p).test(s)),
    ),
    splitlines: (i.subjects as string[]).map(pySplitlines),
  }),
  loop: executeWith(makeLoop),
  "loop-resume": resume(makeLoop),
  reflection: executeWith(makeReflection),
  "reflection-resume": resume(makeReflection),
  supervised,
  "supervised-resume": resume(makeSupervised),
});
