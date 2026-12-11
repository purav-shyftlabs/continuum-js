// TS twin of conformance/e2e/workflow_e2e.py (Phase 4 gate): the same workflow for each scenario,
// run through the real AgentRunner with the real OpenAIProvider replaying the Python-recorded
// cassette (agent-e2e-harness routes "gpt-" models to the active cassette fetch).
import { type IContainer, pyJsonDumps, setContainerLocator } from "@shyftlabs/continuum-core";
import { LLMClient } from "@shyftlabs/continuum-llm";
import { getTraceStore } from "@shyftlabs/continuum-trace";
import * as agentPkg from "../../../packages/agent/src/index.js"; // from src: exports point at dist
import * as wfPkg from "../../../packages/agent/src/workflow/index.js";

const { AgentConfig, AgentError, AgentMemoryConfig, AgentRunner, BaseAgent, Route } = agentPkg;
const { LoopConfig, PlanningConfig, ReflectionConfig, RouterConfig, SequentialConfig } = agentPkg;
const { ParallelConfig, TerminationConfig, TerminationType, FailStrategy } = agentPkg;
const { DAGAgent, DebateAgent, DebateConfig, LoopAgent, ParallelAgent, PlannerAgent } = wfPkg;
const { ReflectionAgent, RouterAgent, ScatterAgent, ScatterConfig, SequentialAgent } = wfPkg;
const { SupervisedConfig, SupervisedSequentialAgent } = wfPkg;
type Dict = Record<string, unknown>;
type Agent = InstanceType<typeof BaseAgent>;
type Merge = agentPkg.MergeStrategy;

/** The `call` block of a workflow cassette (a scenario from workflow_e2e.py). */
export interface WorkflowSpec {
  name: string;
  pattern: string;
  base: string;
  input: string;
  agents: { name: string; instructions: string }[];
  merge: string;
  pass_full_history: boolean;
  max_iterations: number;
  max_reflections: number;
  summarise: boolean;
  truncate_chars: number | null;
  replanning: boolean;
  max_steps: number;
  fork_pick: number;
  fork_edit: string;
  expected: Dict;
}

const MODEL = "gpt-4o-mini";
const TOPICS = [
  "billing refund",
  "server outage",
  "weather in Oslo",
  "café menu",
  "日本 travel",
  "alpha project",
];

/** The orchestrator of a scenario (workflow_e2e.build). */
function workflow(spec: WorkflowSpec, subs: Agent[]): Agent {
  const merge = spec.merge as Merge;
  const name = `wf-${spec.base}`;
  const first = subs[0] as Agent;
  switch (spec.base) {
    case "sequential":
      return new SequentialAgent({
        name,
        model: MODEL,
        agents: subs,
        sequentialConfig: new SequentialConfig({ passFullHistory: spec.pass_full_history }),
      });
    case "parallel":
      return new ParallelAgent({
        name,
        model: MODEL,
        agents: subs,
        parallelConfig: new ParallelConfig({ mergeStrategy: merge }),
      });
    case "dag": {
      const dag = new DAGAgent({ name, model: MODEL, mergeStrategy: merge });
      subs.forEach((a, k) => {
        const deps = [...Array(k).keys()].filter((j) => (k + j) % 2 === 1).map((j) => `s${j}`);
        dag.addStage(`s${k}`, a, deps);
      });
      return dag;
    }
    case "loop":
      return new LoopAgent({
        name,
        model: MODEL,
        agent: first,
        loopConfig: new LoopConfig(),
        termination: new TerminationConfig({
          type: TerminationType.LLM_DECISION,
          maxIterations: spec.max_iterations,
        }),
      });
    case "reflection":
      return new ReflectionAgent({
        name,
        model: MODEL,
        agent: first,
        reflectionConfig: new ReflectionConfig({ maxReflections: spec.max_reflections }),
      });
    case "supervised":
      return new SupervisedSequentialAgent({
        name,
        model: MODEL,
        agents: subs,
        supervisedConfig: new SupervisedConfig({
          maxRetries: 1,
          failStrategy: FailStrategy.CONTINUE_ON_ERROR,
        }),
      });
    case "scatter":
      return new ScatterAgent({
        name,
        model: MODEL,
        agents: subs,
        scatterConfig: new ScatterConfig({
          mergeStrategy: merge,
          failStrategy: FailStrategy.CONTINUE_ON_ERROR,
        }),
      });
    case "debate":
      return new DebateAgent({
        name,
        model: MODEL,
        proAgent: first,
        conAgent: subs[1] as Agent,
        judgeAgent: subs.at(-1) as Agent,
        debateConfig: new DebateConfig({
          summariseArguments: spec.summarise,
          truncateChars: spec.truncate_chars,
        }),
      });
    case "planner_single":
    case "planner_pool": {
      const pool = spec.base === "planner_pool";
      return new PlannerAgent({
        name,
        model: MODEL,
        agent: pool ? null : first,
        agents: pool ? subs : [],
        planningConfig: new PlanningConfig({
          enableReplanning: spec.replanning,
          maxSteps: spec.max_steps,
          replanOnFailure: false,
        }),
      });
    }
    default:
      return new RouterAgent({
        name,
        model: MODEL,
        routes: subs
          .slice(0, TOPICS.length)
          .map(
            (a, k) =>
              new Route({ agentName: a.name, description: `${a.name} handles ${TOPICS[k]}` }),
          ),
        fallbackAgentName: (subs.at(-1) as Agent).name,
        routerConfig: new RouterConfig({
          routingStrategy: spec.base === "router_llm" ? "llm" : "rule_based",
        }),
      });
  }
}

/** The runner and workflow of a scenario; the LLM client is shared by runner and container. */
export function build(spec: WorkflowSpec): { runner: InstanceType<typeof AgentRunner>; wf: Agent } {
  const llm = new LLMClient({ enableLangfuse: false });
  setContainerLocator(
    () =>
      ({
        llmClient: llm,
        memoryClient: null,
        sessionClient: null,
        systemOneClassifier: null,
        hasSystemOneClassifier: () => false,
      }) as unknown as IContainer,
  );
  getTraceStore.cacheClear();
  const noMem = new AgentMemoryConfig({ searchMemories: false, storeMemories: false });
  const config = new AgentConfig({ logToSession: false });
  const subs = spec.agents.map(
    (a) =>
      new BaseAgent({
        name: a.name,
        instructions: a.instructions,
        model: MODEL,
        config,
        memoryConfig: noMem,
      }),
  );
  const wf = workflow(spec, subs);
  const registry: Record<string, Agent> = spec.base.startsWith("router_")
    ? Object.fromEntries(subs.map((a) => [a.name, a]))
    : {};
  const runner = new AgentRunner({ llmClient: llm, agentRegistry: { ...registry, [wf.name]: wf } });
  return { runner, wf };
}

const VOLATILE = new Set(["timestamp", "started_at", "completed_at", "created_at"]);
const IDS = /run_[0-9a-f]{16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** workflow_e2e.normalize: wall-clock fields and generated run ids. */
export function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        VOLATILE.has(k) && v != null ? "<ts>" : normalize(v),
      ]),
    );
  }
  return typeof value === "string" ? value.replace(IDS, "<id>") : value;
}

/** workflow_e2e.observe: the compared fields of a response, with its serialized trace. */
export function observe(res: agentPkg.AgentResponse): Dict {
  const u = res.usage;
  return {
    content: res.content,
    status: res.status,
    error: res.error,
    turn_count: res.turnCount,
    agent_name: res.agentName,
    agents_used: [...res.agentsUsed],
    usage: [u.promptTokens, u.completionTokens, u.totalTokens],
    trace: pyJsonDumps(normalize(res.decisionTrace), { ensureAscii: false, sortKeys: true }),
  };
}

/** Fork `runId` at the step `spec.fork_pick` selects among `steps` (non-marker steps only). */
export async function forkRun(
  runner: InstanceType<typeof AgentRunner>,
  spec: WorkflowSpec,
  runId: string,
  steps: Dict[],
): Promise<Dict> {
  const candidates = steps.filter((s) => s.kind !== "workflow_step");
  const step = candidates[Math.trunc(spec.fork_pick * candidates.length)]?.step_id as string;
  const forked = await runner.fork(runId, step, {
    override: { replace_last_user: spec.fork_edit },
  });
  return { from_step: step, ...observe(forked) };
}

/** workflow_e2e.run: the scenario (and its fork) and its observable result. */
export async function run(spec: WorkflowSpec): Promise<Dict> {
  const { runner, wf } = build(spec);
  const out: Dict = {};
  try {
    const res = await runner.run(wf, spec.input);
    out.response = observe(res);
    if (spec.pattern === "fork") {
      const trace = res.decisionTrace as { run_id: string; steps: Dict[] };
      out.fork = await forkRun(runner, spec, trace.run_id, trace.steps);
    }
  } catch (e) {
    if (!(e instanceof AgentError) && (e as Error | null)?.name !== "ValueError") throw e;
    out.raised = {
      type: (e as Error).name,
      message: String((e as Error).message).replace(IDS, "<id>"),
    };
  }
  return out;
}
