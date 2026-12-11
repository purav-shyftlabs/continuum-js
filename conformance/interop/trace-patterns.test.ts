// TS-only: decision traces from every trace-owning workflow pattern cross languages through a real
// Redis trace store (spec 01 section 6 WP8, spec 02 section 3). For one recorded scenario per
// pattern (conformance/e2e/workflow_e2e.py cassettes; DAG owns no trace), Python runs the workflow
// and saves its trace; TS reads it, re-serialises it to the stored bytes, and replays the scenario
// on the cassette to an identical trace (diff_traces: nothing changed). Then TS writes the trace and
// the real Python reads it (py-agent-interop.py trace). Forking a trace written by the other
// language is covered for the forkable patterns by conformance/runners/ts/workflow-trace-interop.
// Env-gated: CONTINUUM_E2E_REDIS=1 with REDIS_HOST/REDIS_PORT, and the Python venv (.cache/py or
// CONTINUUM_PY) with the SDK at reference/continuum-python/src (or CONTINUUM_PY_SRC).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { pyJsonDumps, setContainerLocator } from "@shyftlabs/continuum-core";
import { diffTraces, getTraceStore, type RedisTraceStore } from "@shyftlabs/continuum-trace";
import { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";
import { CASSETTE_DIR, cassette } from "../../packages/test-utils/src/cassette.ts";
import { overrideSettings } from "../../packages/test-utils/src/settings.ts";
import { useFetch } from "../runners/ts/agent-e2e-harness.ts";
import {
  build,
  normalize,
  observe,
  type WorkflowSpec,
} from "../runners/ts/workflow-e2e-harness.ts";

type Dict = Record<string, unknown>;
const ROOT = new URL("../../", import.meta.url).pathname;
const PYTHON = process.env.CONTINUUM_PY || `${ROOT}.cache/py/bin/python`;
const enabled = process.env.CONTINUUM_E2E_REDIS === "1" && existsSync(PYTHON);
const HOST = process.env.REDIS_HOST || "localhost";
const PORT = process.env.REDIS_PORT || "6379";
const dir = `${CASSETTE_DIR}/workflows`;
// The first scenario of each pattern that owns a trace (all but dag; fork-* are forks of these).
const scenarios = existsSync(dir)
  ? [...new Set(readdirSync(dir).map((f) => f.replace(/-\d+\.json$/, "")))]
      .filter((p) => p !== "dag" && p !== "fork" && !p.endsWith(".json"))
      .sort()
      .map((p) => `${p}-00`)
  : [];
const load = (name: string) =>
  (JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8")) as { call: WorkflowSpec }).call;
const expected = (spec: WorkflowSpec) => (spec.expected as { response: Dict }).response;

function python(script: string, ...args: string[]): Dict {
  const out = execFileSync(PYTHON, [`${ROOT}conformance/${script}`, ...args], {
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      DECISION_TRACE_STORE: "redis",
      SESSION_REDIS_HOST: HOST,
      SESSION_REDIS_PORT: PORT,
      LOG_LEVEL: "ERROR",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out.trim().split("\n").at(-1) as string) as Dict;
}

function useRedisStore(): void {
  overrideSettings({
    decisionTraceEnabled: true,
    decisionTraceDetail: "full",
    decisionTraceStore: "redis",
    decisionTraceCheckpoint: true,
    sessionRedisHost: HOST,
    sessionRedisPort: Number(PORT),
  });
  getTraceStore.cacheClear();
}

/** Run a scenario in TS on its cassette with the Redis store; the trace lands in Redis. */
async function runTs(spec: WorkflowSpec, name: string) {
  useRedisStore();
  useFetch(cassette(`workflows/${name}`, { mode: "replay" }));
  const { runner, wf } = build(spec);
  return runner.run(wf, spec.input);
}

const raw = async (runId: string): Promise<string | null> => {
  const redis = new Redis({ host: HOST, port: Number(PORT) });
  try {
    return await redis.get(`orchestrator:trace:${runId}`);
  } finally {
    redis.disconnect();
  }
};

afterEach(async () => {
  useFetch(null);
  setContainerLocator(null);
  const store = getTraceStore() as RedisTraceStore;
  if (typeof store.client === "function") {
    ((await store.client()) as { disconnect?: () => void }).disconnect?.();
  }
  getTraceStore.cacheClear();
});

describe.skipIf(!enabled)("workflow decision traces cross languages through Redis", () => {
  it("covers several workflow patterns", () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(10);
  });

  for (const name of scenarios) {
    it(`${name}: Python writes the trace, TS reads and replays it`, async () => {
      const spec = load(name);
      const parent = python("e2e/workflow_e2e.py", "parent", name);
      expect(parent.response).toEqual(expected(spec));
      const runId = parent.run_id as string;
      useRedisStore();
      const stored = await getTraceStore().get(runId);
      expect(stored).not.toBeNull();
      if (!stored) return;
      const dict = stored.toDict();
      expect(pyJsonDumps(dict)).toBe(await raw(runId)); // byte-identical re-serialisation
      expect(pyJsonDumps(normalize(dict), { ensureAscii: false, sortKeys: true })).toBe(
        (parent.response as Dict).trace,
      );
      // Replay the scenario in TS: the same steps, decisions and answer as the Python trace.
      const res = await runTs(spec, name);
      const replayed = await getTraceStore().get((res.decisionTrace as Dict).run_id as string);
      expect(replayed).not.toBeNull();
      if (!replayed) return;
      const d = diffTraces(stored, replayed);
      expect(d.steps_changed).toBe(0);
      expect(d.final_response.changed).toBe(false);
      expect(observe(res)).toEqual(expected(spec));
    });

    it(`${name}: TS writes the trace, Python reads it`, async () => {
      const spec = load(name);
      const res = await runTs(spec, name);
      expect(observe(res)).toEqual(expected(spec));
      const runId = (res.decisionTrace as Dict).run_id as string;
      const got = python("interop/py-agent-interop.py", "trace", runId)[runId] as Dict;
      expect(got).not.toBeNull();
      expect(got.bytes_equal).toBe(true);
      expect(got.trace).toBe(expected(spec).trace);
    });
  }
});
