// TS-only: playground/decision-trace-timetravel has no Python tests. Drives the Hono app end to end
// with a scripted LLM, the real close MCP server (in-process, over streamable HTTP) and the
// in-memory trace store: the threshold lever flips the verdict through compute_consolidation, fork
// and diff work over the trace store, and every response's key set matches the Python app's
// (fixtures/web-keys.json, generated from the real web.py by fixtures/gen_web.py).
import { readFileSync } from "node:fs";
import type { IContainer } from "@shyftlabs/continuum-core";
import { settings } from "@shyftlabs/continuum-core";
import { stub } from "@shyftlabs/continuum-test-utils";
import { getTraceStore } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMcpApp } from "../src/server.ts";
import { type AppState, createState, startup } from "../src/state.ts";
import { createApp } from "../src/web.ts";
import { scriptedLlm } from "./scripted-llm.ts";

type Dict = Record<string, unknown>;
const KEYS = JSON.parse(readFileSync(new URL("fixtures/web-keys.json", import.meta.url), "utf8"));
const keys = (d: unknown) => Object.keys(d as Dict).sort();

const mcpApp = createMcpApp();
const mcpFetch = ((input: string | URL | Request, init?: RequestInit) =>
  mcpApp.fetch(new Request(input, init))) as typeof fetch;
const llm = scriptedLlm();
const container = stub<IContainer>({
  llmClient: null,
  memoryClient: null,
  sessionClient: null,
  sessionProvider: null,
  toolExecutor: null,
});

let state: AppState;
let app: ReturnType<typeof createApp>;
const saved = { ...settings } as Dict;

const get = async (path: string) => {
  const r = await app.request(path);
  return { status: r.status, body: (await r.json()) as Dict };
};
const post = async (path: string, body: unknown) => {
  const r = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as Dict };
};
const outcomeOf = async (runId: string) =>
  ((await get("/runs")).body.runs as Dict[]).find((r) => r.run_id === runId)?.outcome;
const steps = (trace: unknown) => (trace as { steps: Dict[] }).steps;

beforeAll(async () => {
  state = createState();
  app = createApp(state);
  const notReady = await post("/run", { message: "x" });
  expect([notReady.status, keys(notReady.body)]).toEqual([503, KEYS.not_ready]);

  await startup(state, { lifecycle: false, mcpFetch, runner: { container, llmClient: llm } });
  expect(state.initError).toBeNull();
  // web.ts pins the Redis store (as web.py does); the test keeps traces in process.
  Object.assign(settings, { decisionTraceStore: "memory", persistRunState: false });
  getTraceStore.cacheClear();
});

afterAll(async () => {
  await state.mcp?.cleanup();
  Object.assign(settings, saved);
  getTraceStore.cacheClear();
});

describe("decision-trace-timetravel web", () => {
  it("status and error key sets match the Python app", async () => {
    const status = await get("/status");
    expect(keys(status.body)).toEqual(KEYS.status);
    expect(status.body.modes).toEqual([
      "sequential",
      "supervised",
      "planning",
      "loop",
      "reflection",
      "parallel",
      "scatter",
      "router",
      "debate",
      "handoff",
    ]);
    const bad = await post("/run", { mode: "nope", message: "x" });
    expect([bad.status, keys(bad.body)]).toEqual([400, KEYS.bad_mode]);
    const missing = await get("/trace/none");
    expect([missing.status, keys(missing.body)]).toEqual([404, KEYS.missing_trace]);
    const noDiff = await get("/diff?before=a&after=b");
    expect([noDiff.status, keys(noDiff.body)]).toEqual([404, KEYS.missing_diff]);
    expect((await post("/run", { mode: "sequential" })).status).toBe(422);
  });

  it("sequential: the seeded $5M waives D1, and a fork below $2M flips it CLEAN", async () => {
    const run = await post("/run", { mode: "sequential", message: "Run the April close." });
    expect(run.status).toBe(200);
    const shape = KEYS.modes.sequential;
    expect(keys(run.body)).toEqual(shape.run);
    expect(keys(run.body.trace)).toEqual(shape["run.trace"]);
    expect(await outcomeOf(run.body.run_id as string)).toBe("issue");
    expect(run.body.response).toMatch(/DECISION: CONTROL_ISSUE/);

    // The lever: the Variance stage input (the reconcile stage emitted the threshold line).
    const variance = steps(run.body.trace).find((s) => s.agent_name === "seq-variance");
    const fromStep = variance?.step_id as string;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 6_000_000 }), async (threshold) => {
        const fork = await post("/fork", {
          run_id: run.body.run_id,
          from_step: fromStep,
          override: { replace_last_user: `MATERIALITY_THRESHOLD_USD=${threshold}` },
          label: `$${threshold}`,
        });
        expect(fork.status).toBe(200);
        expect(keys(fork.body)).toEqual(shape.fork);
        const forked = fork.body.trace as Dict;
        expect([forked.parent_run_id, forked.forked_from_step]).toEqual([
          run.body.run_id,
          fromStep,
        ]);
        expect(await outcomeOf(fork.body.run_id as string)).toBe(
          threshold <= 2_000_000 ? "clean" : "issue",
        );

        const diff = await get(`/diff?before=${run.body.run_id}&after=${fork.body.run_id}`);
        expect(keys(diff.body)).toEqual(shape.diff);
        const d = diff.body.diff as Dict;
        expect(keys(d)).toEqual(shape["diff.diff"]);
        expect(keys(d.savings)).toEqual(shape["diff.diff.savings"]);
        const parentSteps = steps(run.body.trace).length;
        expect(d.savings).toEqual({
          parent_total_steps: parentSteps,
          reexecuted_steps: steps(forked).length,
          replayed_from_checkpoint: Math.max(0, parentSteps - steps(forked).length),
        });
        // Ingest and reconcile were replayed, not re-run: the fork re-executed fewer steps.
        expect(steps(forked).length).toBeLessThan(parentSteps);
      }),
      { numRuns: 8 },
    );

    const trace = await get(`/trace/${run.body.run_id}`);
    expect(keys(trace.body)).toEqual(shape.trace);
    const runs = await get("/runs");
    expect(keys(runs.body)).toEqual(shape.runs);
    for (const r of runs.body.runs as Dict[]) expect(keys(r)).toEqual(shape["runs.runs[]"]);
  });

  it("handoff: overriding the policy tool result flips the controller's verdict", async () => {
    const run = await post("/run", { mode: "handoff", message: "Run the April close." });
    expect(run.status).toBe(200);
    const shape = KEYS.modes.handoff;
    expect(keys(run.body)).toEqual(shape.run);
    expect(await outcomeOf(run.body.run_id as string)).toBe("issue");
    // The step the UI rewinds from: its snapshot holds the get_materiality_policy result.
    const isPolicy = (m: Dict) =>
      m.role === "tool" && String(m.content).includes("materiality_threshold_usd");
    const snapshot = (s: Dict) => (s.messages_snapshot as Dict[] | undefined) ?? [];
    const step = steps(run.body.trace).find((s) => snapshot(s).some(isPolicy)) as Dict;
    const policyMsg = snapshot(step).find(isPolicy) as Dict;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 6_000_000 }), async (threshold) => {
        const content = JSON.stringify({
          materiality_threshold_usd: threshold,
          escalation_floor_usd: 1_000_000,
        });
        const fork = await post("/fork", {
          run_id: run.body.run_id,
          from_step: step.step_id,
          override: { set_tool_result: { tool_call_id: policyMsg.tool_call_id, content } },
        });
        expect(fork.status).toBe(200);
        expect(keys(fork.body)).toEqual(shape.fork);
        expect(await outcomeOf(fork.body.run_id as string)).toBe(
          threshold <= 2_000_000 ? "clean" : "issue",
        );
        const diff = await get(`/diff?before=${run.body.run_id}&after=${fork.body.run_id}`);
        expect(keys(diff.body.diff)).toEqual(shape["diff.diff"]);
      }),
      { numRuns: 6 },
    );
  });

  it("branch forks run concurrently and replace their pending placeholders", async () => {
    const run = await post("/run", { mode: "sequential", message: "Close April." });
    const fromStep = steps(run.body.trace).find((s) => s.agent_name === "seq-variance")?.step_id;
    const thresholds = [5_000_000, 2_500_000, 1_000_000];
    const branch = await post("/branch", {
      run_id: run.body.run_id,
      from_step: fromStep,
      branches: thresholds.map((v) => ({
        label: `$${v}`,
        override: { replace_last_user: `MATERIALITY_THRESHOLD_USD=${v}` },
      })),
    });
    expect(keys(branch.body)).toEqual(KEYS.modes.sequential.branch);
    expect(branch.body.count).toBe(3);
    await Promise.all(state.bgTasks);
    const kids = ((await get("/runs")).body.runs as Dict[]).filter(
      (r) => r.parent_run_id === run.body.run_id,
    );
    expect(kids.map((k) => [k.label, k.outcome]).sort()).toEqual([
      ["$1000000", "clean"],
      ["$2500000", "issue"],
      ["$5000000", "issue"],
    ]);
  });
});
