// Phase 4 gate (spec 02 section 1.1, spec 08 sections 3.5 and 4.3): every cassette in
// conformance/cassettes/workflows was recorded by the REAL Python AgentRunner
// (conformance/e2e/workflow_e2e.py) for one generated scenario of one of the 13 workflow patterns:
// sequential, parallel, dag, loop, reflection, supervised, scatter, debate, planner (single and pool),
// router (llm and rule_based) and fork (resume_from on each forkable orchestrator). The TS
// AgentRunner replays the same cassette (the whole request body must match, in any order) and must
// return the same response and the byte-identical serialized decision trace.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { setContainerLocator } from "@shyftlabs/continuum-core";
import { afterEach, describe, expect, it } from "vitest";
import { CASSETTE_DIR, cassette } from "../../../packages/test-utils/src/cassette.ts";
import { overrideSettings } from "../../../packages/test-utils/src/settings.ts";
import { useFetch } from "./agent-e2e-harness.ts";
import { run, type WorkflowSpec } from "./workflow-e2e-harness.ts";

const PATTERNS = [
  "sequential",
  "parallel",
  "dag",
  "loop",
  "reflection",
  "supervised",
  "scatter",
  "debate",
  "planner_single",
  "planner_pool",
  "router_llm",
  "router_rule",
  "fork",
];
const dir = `${CASSETTE_DIR}/workflows`;
const names = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => f.slice(0, -5))
  : [];
const load = (name: string) =>
  (JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8")) as { call: WorkflowSpec }).call;

afterEach(() => {
  useFetch(null);
  setContainerLocator(null);
});

describe("workflow patterns end to end on cassettes", () => {
  it("covers all 13 workflow patterns", () => {
    expect(new Set(names.map((n) => load(n).pattern))).toEqual(new Set(PATTERNS));
  });

  for (const name of names) {
    it(`${name} matches Python`, async () => {
      overrideSettings({
        decisionTraceEnabled: true,
        decisionTraceDetail: "full",
        decisionTraceStore: "memory",
        decisionTraceCheckpoint: true,
      });
      const spec = load(name);
      const fetch = cassette(`workflows/${name}`, { mode: "replay" });
      useFetch(fetch);
      const got = await run(spec);
      // the serialized decision traces are compared as strings, byte for byte
      const exp = spec.expected as Record<string, Record<string, unknown> | undefined>;
      expect((got.response as Record<string, unknown> | undefined)?.trace).toBe(
        exp.response?.trace,
      );
      expect((got.fork as Record<string, unknown> | undefined)?.trace).toBe(exp.fork?.trace);
      expect(got).toEqual(spec.expected);
      expect(fetch.unused()).toBe(0);
    });
  }
});
