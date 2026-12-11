// Ported from playground/decision-trace-timetravel/web.py: Web UI + REST backend.
//
// Exercises the multi-agent Decision Trace work (handoff fork + workflow fork) end to end against
// the real runner, MCP tools and Redis.
//
//   POST /run    {mode, message}          run a topology; persist + return its trace
//   GET  /runs                            in-process run index → tree
//   GET  /trace/{id}                      reload a trace from the store (full detail)
//   POST /fork   {run_id, from_step, ...} runner.fork: handoff resume OR Forkable
//   POST /branch {run_id, from_step, branches}  fork several ways concurrently
//   GET  /diff   ?before&after            diffTraces
//
// Usage: terminal 1 `pnpm server` (MCP tools on :8896), terminal 2 `pnpm web` (UI on :8087).
import "@shyftlabs/continuum-runtime";
import "@shyftlabs/continuum-llm-openai/register";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { zValidator } from "@hono/zod-validator";
import { createRunContext } from "@shyftlabs/continuum-agent";
import { getLogger, LogLevel, setupLogging } from "@shyftlabs/continuum-core";
import { diffTraces, getTraceStore } from "@shyftlabs/continuum-trace";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { defaultConfig } from "./config.ts";
import {
  type AppState,
  createState,
  forkAgentArg,
  registerRun,
  shutdown,
  startup,
  traceDict,
  WORKFLOW_MODES,
} from "./state.ts";

const logger = getLogger("decision_trace_timetravel.web");

const HTML_PAGE = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

type Dict = Record<string, unknown>;
type Executable = { execute(input: string, runner: unknown, ctx: unknown): Promise<Response> };
type Response = { runId?: string | null; content: string | null };

// Request bodies (Python pydantic models). Invalid input answers 422 like FastAPI.
// shortcut: the 422 body carries zod issues, not FastAPI's exact `detail` items.
const invalid = (r: { success: boolean; error?: { issues: unknown } }, c: Context) =>
  r.success ? undefined : c.json({ detail: r.error?.issues }, 422);
const RunRequest = z.object({ mode: z.string().default("handoff"), message: z.string() });
const ForkRequest = z.object({
  run_id: z.string(),
  from_step: z.string(),
  override: z.record(z.unknown()).nullish(),
  label: z.string().nullish(),
});
const BranchRequest = z.object({
  run_id: z.string(),
  from_step: z.string(),
  branches: z.array(z.record(z.unknown())), // [{label, override}, ...], forked concurrently
});
const DiffQuery = z.object({ before: z.string(), after: z.string() });

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The REST app over `state` (routes, methods and JSON keys as in web.py). */
export function createApp(state: AppState): Hono {
  const app = new Hono();
  const notReady = (c: Context) =>
    state.ready ? null : c.json({ error: state.initError ?? "starting up" }, 503);

  app.get("/status", (c) =>
    c.json({
      ready: state.ready,
      error: state.initError,
      modes: [...state.entries.keys()],
      model: defaultConfig.model,
      run_count: state.runs.size,
    }),
  );

  app.get("/runs", (c) => c.json({ runs: [...state.runs.values()].sort((a, b) => a.seq - b.seq) }));

  app.get("/trace/:run_id", async (c) => {
    const nr = notReady(c);
    if (nr) return nr;
    const runId = c.req.param("run_id");
    const t = await traceDict(runId);
    if (t === null) return c.json({ error: `No trace for ${runId}` }, 404);
    return c.json({ trace: t });
  });

  app.post("/run", zValidator("json", RunRequest, invalid), async (c) => {
    const nr = notReady(c);
    if (nr) return nr;
    const req = c.req.valid("json");
    const entry = state.entries.get(req.mode);
    if (!entry || !state.runner) return c.json({ error: `unknown mode ${req.mode}` }, 400);
    const ctx = createRunContext({ maxTurns: defaultConfig.maxTurns });
    let resp: Response;
    try {
      resp = WORKFLOW_MODES.has(req.mode)
        ? await (entry as unknown as Executable).execute(req.message, state.runner, ctx)
        : await state.runner.run(entry, req.message, { context: ctx });
    } catch (e) {
      logger.error("run failed: %s", errorMessage(e));
      return c.json({ error: errorMessage(e) }, 500);
    }
    const runId = resp.runId || ctx.runId;
    const chars = [...req.message]; // Python slices by code point
    const label = `[${req.mode}] ${chars.slice(0, 38).join("")}${chars.length > 38 ? "…" : ""}`;
    const trace = await traceDict(runId);
    registerRun(state, runId, req.mode, label, req.message, resp.content ?? "", { trace });
    return c.json({ run_id: runId, response: resp.content, trace });
  });

  app.post("/fork", zValidator("json", ForkRequest, invalid), async (c) => {
    const nr = notReady(c);
    if (nr) return nr;
    const req = c.req.valid("json");
    const parent = state.runs.get(req.run_id);
    // Workflows resume via the orchestrator (Forkable); handoffs resume the step's agent.
    const [mode, agent] = forkAgentArg(state, req.run_id);
    let resp: Response;
    try {
      resp = await (state.runner as NonNullable<AppState["runner"]>).fork(
        req.run_id,
        req.from_step,
        { override: req.override ?? null, agent, label: req.label ?? null },
      );
    } catch (e) {
      logger.error("fork failed: %s", errorMessage(e));
      return c.json({ error: errorMessage(e) }, 400);
    }
    const runId = resp.runId as string;
    const trace = await traceDict(runId);
    registerRun(
      state,
      runId,
      mode,
      req.label || `fork @ ${req.from_step}`,
      parent?.query ?? "",
      resp.content ?? "",
      { parent: req.run_id, fromStep: req.from_step, trace },
    );
    return c.json({ run_id: runId, response: resp.content, trace });
  });

  /** One branch, fire-and-forget; replaces its pending placeholder when it completes. */
  async function branchFork(
    runId: string,
    fromStep: string,
    override: Dict | null,
    label: string,
    placeholderId: string,
  ): Promise<void> {
    const [mode, agent] = forkAgentArg(state, runId);
    try {
      const runner = state.runner as NonNullable<AppState["runner"]>;
      const resp = await runner.fork(runId, fromStep, { override, agent, label });
      const parent = state.runs.get(runId);
      const trace = await traceDict(resp.runId as string);
      registerRun(
        state,
        resp.runId as string,
        mode,
        label,
        parent?.query ?? "",
        resp.content ?? "",
        {
          parent: runId,
          fromStep,
          trace,
        },
      );
      state.runs.delete(placeholderId);
    } catch (e) {
      logger.error("branch fork failed: %s", errorMessage(e));
      const pending = state.runs.get(placeholderId);
      if (pending) {
        pending.outcome = "error";
        pending.label = `${label} (failed)`;
      }
    }
  }

  // Branch & compare: fork the same step several ways CONCURRENTLY (fire-and-forget); the UI
  // polls /runs and fills the comparison in as each finishes.
  app.post("/branch", zValidator("json", BranchRequest, invalid), async (c) => {
    const nr = notReady(c);
    if (nr) return nr;
    const req = c.req.valid("json");
    const [mode] = forkAgentArg(state, req.run_id);
    const started: string[] = [];
    for (const b of req.branches) {
      const label = "label" in b ? (b.label as string) : "branch";
      const pid = `pending-${state.seq.next()}`;
      state.runs.set(pid, {
        run_id: pid,
        mode,
        label,
        query: "",
        parent_run_id: req.run_id,
        forked_from_step: req.from_step,
        outcome: "pending",
        seq: state.seq.next(),
      });
      const override = (b.override ?? null) as Dict | null;
      const task = branchFork(req.run_id, req.from_step, override, label, pid);
      state.bgTasks.add(task);
      void task.finally(() => state.bgTasks.delete(task));
      started.push(pid);
    }
    return c.json({ started, count: started.length });
  });

  app.get("/diff", zValidator("query", DiffQuery, invalid), async (c) => {
    const nr = notReady(c);
    if (nr) return nr;
    const { before, after } = c.req.valid("query");
    const store = getTraceStore();
    const a = await store.get(before);
    const b = await store.get(after);
    if (a === null || b === null) return c.json({ error: "run(s) not found" }, 404);
    // Time-travel savings: a fork re-executes only steps from the fork point on; earlier steps
    // were replayed from the checkpoint (no LLM/tool calls).
    const diff = {
      ...diffTraces(a, b),
      savings: {
        parent_total_steps: a.steps.length,
        reexecuted_steps: b.steps.length,
        replayed_from_checkpoint: Math.max(0, a.steps.length - b.steps.length),
      },
    };
    return c.json({ diff });
  });

  app.get("/", (c) => c.html(HTML_PAGE));
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("../../_shared/providers.ts");
  setupLogging({ level: LogLevel.INFO });
  const state = createState();
  await startup(state);
  const server = serve({
    fetch: createApp(state).fetch,
    port: defaultConfig.webPort,
    hostname: "0.0.0.0",
  });
  console.log(`Decision-Trace TimeTravel UI at http://localhost:${defaultConfig.webPort}`);
  console.log(`Make sure the MCP server is running:  pnpm server  (:${defaultConfig.mcpPort})`);
  const stop = () => server.close(() => void shutdown(state).then(() => process.exit(0)));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
