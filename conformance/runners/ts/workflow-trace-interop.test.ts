// Phase 4 gate, "traces are interchangeable" (spec 02 section 6 WP7, cross-language smoke test): for
// each fork scenario recorded by Python (conformance/e2e/workflow_e2e.py), the parent run's decision
// trace is written into a real Redis by one language and read and forked by the other. The fork must
// equal the recorded fork result (response and serialized trace), and its cassette requests (strict
// body match) only line up when the reader restored the writer's checkpoints exactly.
// Env-gated: CONTINUUM_E2E_REDIS=1 with REDIS_HOST/REDIS_PORT, and the Python venv (.cache/py or
// CONTINUUM_PY) with the SDK at reference/continuum-python/src (or CONTINUUM_PY_SRC).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { setContainerLocator } from "@shyftlabs/continuum-core";
import { getTraceStore, type RedisTraceStore } from "@shyftlabs/continuum-trace";
import { afterEach, describe, expect, it } from "vitest";
import { CASSETTE_DIR, cassette } from "../../../packages/test-utils/src/cassette.ts";
import { overrideSettings } from "../../../packages/test-utils/src/settings.ts";
import { useFetch } from "./agent-e2e-harness.ts";
import { build, forkRun, observe, type WorkflowSpec } from "./workflow-e2e-harness.ts";

type Dict = Record<string, unknown>;
const ROOT = new URL("../../../", import.meta.url).pathname;
const PYTHON = process.env.CONTINUUM_PY || `${ROOT}.cache/py/bin/python`;
const dir = `${CASSETTE_DIR}/workflows`;
const forks = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.startsWith("fork-"))
      .sort()
      .map((f) => f.slice(0, -5))
  : [];
const load = (name: string) =>
  (JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8")) as { call: WorkflowSpec }).call;
const enabled = process.env.CONTINUUM_E2E_REDIS === "1" && existsSync(PYTHON);
const HOST = process.env.REDIS_HOST || "localhost";
const PORT = process.env.REDIS_PORT || "6379";

/** workflow_e2e.py parent|fork in the real Python SDK, on the same Redis. */
function python(...args: string[]): Dict {
  const out = execFileSync(PYTHON, [`${ROOT}conformance/e2e/workflow_e2e.py`, ...args], {
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      DECISION_TRACE_STORE: "redis",
      SESSION_REDIS_HOST: HOST,
      SESSION_REDIS_PORT: PORT,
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

afterEach(async () => {
  useFetch(null);
  setContainerLocator(null);
  const store = getTraceStore() as RedisTraceStore;
  if (typeof store.client === "function") {
    ((await store.client()) as { disconnect?: () => void }).disconnect?.();
  }
  getTraceStore.cacheClear();
});

describe.skipIf(!enabled)("decision traces cross languages through Redis", () => {
  for (const name of forks) {
    it(`${name}: Python writes the parent trace, TS reads and forks it`, async () => {
      const spec = load(name);
      const parent = python("parent", name);
      expect(parent.response).toEqual((spec.expected as Dict).response);
      useRedisStore();
      useFetch(cassette(`workflows/${name}`, { mode: "replay" }));
      const { runner } = build(spec);
      const stored = await getTraceStore().get(parent.run_id as string);
      expect(stored).not.toBeNull();
      const steps = stored?.toDict().steps as Dict[];
      const got = await forkRun(runner, spec, parent.run_id as string, steps);
      expect(got).toEqual((spec.expected as Dict).fork);
    });

    it(`${name}: TS writes the parent trace, Python reads and forks it`, async () => {
      const spec = load(name);
      useRedisStore();
      useFetch(cassette(`workflows/${name}`, { mode: "replay" }));
      const { runner, wf } = build(spec);
      const res = await runner.run(wf, spec.input);
      expect(observe(res)).toEqual((spec.expected as Dict).response);
      const runId = (res.decisionTrace as Dict).run_id as string;
      expect(python("fork", name, runId)).toEqual((spec.expected as Dict).fork);
    });
  }
});
