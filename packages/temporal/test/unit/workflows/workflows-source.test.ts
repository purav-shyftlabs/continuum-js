// Ported from tests/unit/test_issue04_temporal_eval.py @ continuum 2.1.0 (fa2f7de)
// TestRetryPolicyExplicit only (07-WP5): inspect.getsource becomes a read of the workflow .ts source,
// with the TS option names. AgentWorkflow's activity options live in agent-workflow-state.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SOURCES: Record<string, string> = {
  "continuum.temporal.workflows.agent_workflow": "agent-workflow-state.ts",
  "continuum.temporal.workflows.sequential_workflow": "sequential-workflow.ts",
  "continuum.temporal.workflows.parallel_workflow": "parallel-workflow.ts",
  "continuum.temporal.workflows.loop_workflow": "loop-workflow.ts",
};

const source = (file: string): string =>
  readFileSync(new URL(`../../../src/workflows/${file}`, import.meta.url), "utf8");

describe("TestRetryPolicyExplicit", () => {
  it.each(Object.keys(SOURCES))("test_retry_policy_has_backoff[%s]", (modulePath) => {
    const src = source(SOURCES[modulePath] as string);
    expect(src, `${modulePath} missing initialInterval`).toContain("initialInterval");
    expect(src, `${modulePath} missing backoffCoefficient`).toContain("backoffCoefficient");
    expect(src, `${modulePath} missing maximumInterval`).toContain("maximumInterval");
  });
});
