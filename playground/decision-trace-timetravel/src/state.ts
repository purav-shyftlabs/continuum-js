// Ported from playground/decision-trace-timetravel/web.py (state, startup, shutdown, run index):
// connect the MCP tools, build every topology from BUILDERS and register its agents on one runner.
import {
  AgentRunner,
  type AgentRunnerOptions,
  type BaseAgent,
  RunnerConfig,
} from "@shyftlabs/continuum-agent";
import { getLogger, settings } from "@shyftlabs/continuum-core";
import {
  getContainer,
  getLifecycleManager,
  type OrchestratorLifecycle,
} from "@shyftlabs/continuum-runtime";
import { MCPServerStreamableHttp, MCPUtil, ToolExecutor } from "@shyftlabs/continuum-tools";
import { getTraceStore, TraceDetail } from "@shyftlabs/continuum-trace";
import { BUILDERS } from "./agents.ts";
import { defaultConfig } from "./config.ts";

const logger = getLogger("decision_trace_timetravel.web");

/**
 * Workflow orchestrators: run via `entry.execute()`, fork via `agent: entry`. Everything except
 * "handoff" (which runs via `runner.run` and resumes the step's agent).
 */
export const WORKFLOW_MODES: Set<string> = new Set([
  "sequential",
  "router",
  "loop",
  "reflection",
  "supervised",
  "planning",
  "parallel",
  "scatter",
  "debate",
]);

/** One row of the in-process run index (`GET /runs`); wire keys stay snake_case. */
export interface RunEntry {
  run_id: string;
  mode: string;
  label: string;
  query: string;
  parent_run_id: string | null;
  forked_from_step: string | null;
  outcome: string | null;
  seq: number;
}

export interface AppState {
  lifecycle: OrchestratorLifecycle | null;
  mcp: MCPServerStreamableHttp | null;
  toolExecutor: ToolExecutor | null;
  runner: AgentRunner | null;
  /** mode -> entry agent/orchestrator. */
  entries: Map<string, BaseAgent>;
  runs: Map<string, RunEntry>;
  seq: { next(): number };
  /** Fire-and-forget branch forks still running. */
  bgTasks: Set<Promise<void>>;
  ready: boolean;
  initError: string | null;
}

export function createState(): AppState {
  let n = 0;
  return {
    lifecycle: null,
    mcp: null,
    toolExecutor: null,
    runner: null,
    entries: new Map(),
    runs: new Map(),
    seq: { next: () => n++ },
    bgTasks: new Set(),
    ready: false,
    initError: null,
  };
}

/** Turn the Decision Trace feature on with this app's detail, store and checkpointing. */
export function enableTraceSettings(): void {
  Object.assign(settings, {
    decisionTraceEnabled: true,
    decisionTraceDetail: defaultConfig.decisionTraceDetail,
    decisionTraceStore: defaultConfig.decisionTraceStore,
    decisionTraceCheckpoint: defaultConfig.decisionTraceCheckpoint,
  });
  getTraceStore.cacheClear();
}

export interface StartupOptions {
  /** Initialise the SDK lifecycle (Redis, vector store, ... health). Default true. */
  lifecycle?: boolean;
  /** Custom fetch for the MCP client (tests route it to an in-process server). */
  mcpFetch?: typeof fetch;
  /** Extra runner options (tests inject a scripted LLM client). */
  runner?: AgentRunnerOptions;
}

/** Startup failures are recorded on the state (`/status` reports them) instead of thrown. */
export async function startup(state: AppState, o: StartupOptions = {}): Promise<void> {
  try {
    enableTraceSettings();
    if (o.lifecycle ?? true) {
      state.lifecycle = getLifecycleManager({
        failOnUnhealthy: false,
        verifyConnections: true,
        enableSignalHandlers: false,
      });
      await state.lifecycle.initialize();
    }
    state.mcp = new MCPServerStreamableHttp(
      { url: defaultConfig.mcpUrl, ...(o.mcpFetch ? { fetch: o.mcpFetch } : {}) },
      { name: defaultConfig.mcpServerName, clientSessionTimeoutSeconds: defaultConfig.mcpTimeout },
    );
    await state.mcp.connect();
    const tools = await MCPUtil.getFunctionTools(state.mcp);
    state.toolExecutor = new ToolExecutor({ toolRegistry: new Map([[state.mcp, null]]) });
    await state.toolExecutor.initialize();

    state.runner = new AgentRunner({
      container: getContainer(),
      toolExecutor: state.toolExecutor,
      config: new RunnerConfig({ defaultMaxTurns: defaultConfig.maxTurns }),
      ...o.runner,
    });
    // Build every topology; register every concrete agent on the runner.
    for (const [mode, builder] of Object.entries(BUILDERS)) {
      const [entry, agents] = builder(tools, state.toolExecutor, defaultConfig.model);
      state.entries.set(mode, entry);
      for (const a of agents) state.runner.registerAgent(a);
    }
    state.ready = true;
    logger.info(
      "Decision-Trace TimeTravel ready (modes: %s)",
      [...state.entries.keys()].join(", "),
    );
  } catch (e) {
    state.initError = e instanceof Error ? e.message : String(e);
    logger.error("Startup failed: %s", state.initError);
  }
}

/** Close the MCP session and the SDK lifecycle, ignoring errors (Python's lifespan exit). */
export async function shutdown(state: AppState): Promise<void> {
  await state.mcp?.cleanup().catch(() => {});
  await state.lifecycle?.shutdown().catch(() => {});
}

/** The persisted trace of a run as a FULL-detail dict, or null. */
export async function traceDict(runId: string): Promise<Record<string, unknown> | null> {
  const trace = await getTraceStore().get(runId);
  return trace ? trace.toDict(TraceDetail.FULL) : null;
}

const VERDICT_RE = /(?:DECISION:\s*|STATUS\s*=\s*)(CLEAN|CONTROL_ISSUE)/gi;

/**
 * The close verdict from the authoritative DECISION:/STATUS= line (not the prose: a CLEAN summary
 * often says "no control issues"). Returns "clean" or "issue".
 */
export function outcome(text: string | null): string | null {
  const last = [...(text ?? "").matchAll(VERDICT_RE)].at(-1);
  if (!last) return null;
  return last[1]?.toUpperCase() === "CONTROL_ISSUE" ? "issue" : "clean";
}

// The deterministic source of truth: compute_consolidation's {"status": ...}. Read THAT from the
// trace rather than the report LLM's free-form DECISION: line, which can disagree. Tolerates the
// escaped quotes of tool results serialised as JSON strings; step status fields are
// completed/running/error, never CLEAN/CONTROL_ISSUE, so only the consolidation result matches.
const STATUS_RE = /\\?"status\\?"\s*:\s*\\?"(CLEAN|CONTROL_ISSUE)/gi;

/** Deterministic verdict from compute_consolidation's status in the trace, or null. */
export function outcomeFromTrace(trace: unknown): string | null {
  if (!trace) return null;
  const last = [...JSON.stringify(trace).matchAll(STATUS_RE)].at(-1);
  if (!last) return null;
  return last[1]?.toUpperCase() === "CONTROL_ISSUE" ? "issue" : "clean";
}

export interface RegisterOptions {
  parent?: string | null;
  fromStep?: string | null;
  trace?: unknown;
}

/** Add a finished run to the index. */
export function registerRun(
  state: AppState,
  runId: string,
  mode: string,
  label: string,
  query: string,
  final: string,
  o: RegisterOptions = {},
): RunEntry {
  const entry: RunEntry = {
    run_id: runId,
    mode,
    label,
    query,
    parent_run_id: o.parent ?? null,
    forked_from_step: o.fromStep ?? null,
    // Prefer the deterministic tool verdict; fall back to the LLM DECISION: line.
    outcome: outcomeFromTrace(o.trace) ?? outcome(final),
    seq: state.seq.next(),
  };
  state.runs.set(runId, entry);
  return entry;
}

/** `[mode, agent]` for forking a run: workflows resume via the orchestrator (Forkable). */
export function forkAgentArg(state: AppState, runId: string): [string, BaseAgent | null] {
  const mode = state.runs.get(runId)?.mode ?? "handoff";
  return [mode, WORKFLOW_MODES.has(mode) ? (state.entries.get(mode) ?? null) : null];
}
