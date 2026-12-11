// Ported from tests/unit/agent/test_workflow_policy_scope.py @ continuum 2.1.0 (fa2f7de)
// publishActivePolicy publishes the workflow agent's policy context for an execute() call, with the
// RunContext positional or in an options object, and is a no-op without one. Labels and names are
// generated. TestAllWorkflowExecutesDecorated checks every orchestrator's execute() carries the marker.
import { getActivePolicy, PolicyStore } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createRunContext,
  PUBLISHES_ACTIVE_POLICY,
  publishActivePolicy,
  type RunContext,
} from "../../../src/index.js";
import {
  DAGAgent,
  DebateAgent,
  LoopAgent,
  ParallelAgent,
  PlannerAgent,
  ReflectionAgent,
  RouterAgent,
  ScatterAgent,
  SequentialAgent,
  SupervisedSequentialAgent,
} from "../../../src/workflow/index.js";
import { agentName, runs } from "./fake-runner.js";

const labels = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 1, maxLength: 3 });

describe("TestPublishActivePolicyDecorator", () => {
  it("test_publishes_ambient_with_positional_context", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, labels, async (name, labs) => {
        const captured: { ap?: ReturnType<typeof getActivePolicy> } = {};
        const wf = {
          name,
          policyStore: new PolicyStore(),
          execute: publishActivePolicy(async function (
            this: { name: string },
            _input: string,
            _runner: unknown,
            _context: RunContext,
          ) {
            captured.ap = getActivePolicy();
            return "ok";
          }),
        };
        const ctx = createRunContext({ dataLabels: labs });
        expect(await wf.execute("in", null, ctx)).toBe("ok");
        expect(captured.ap?.subject).toBe(name);
        expect(captured.ap?.dataLabels).toEqual(new Set(labs));
        expect(getActivePolicy()).toBeNull();
      }),
      runs,
    );
  });

  it("test_publishes_ambient_with_keyword_context", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, labels, async (name, labs) => {
        const captured: { ap?: ReturnType<typeof getActivePolicy> } = {};
        const wf = {
          name,
          policyStore: new PolicyStore(),
          execute: publishActivePolicy(async function (
            this: { name: string },
            _input: string,
            _options: { context: RunContext },
          ) {
            captured.ap = getActivePolicy();
            return "ok";
          }),
        };
        await wf.execute("in", { context: createRunContext({ dataLabels: labs }) });
        expect(captured.ap).not.toBeNull();
        expect(captured.ap?.dataLabels).toEqual(new Set(labs));
      }),
      runs,
    );
  });

  it("test_no_context_is_safe_noop", async () => {
    const wf = {
      name: "wf3",
      policyStore: null,
      execute: publishActivePolicy(async function (this: { name: string }, _input: string) {
        return getActivePolicy();
      }),
    };
    expect(await wf.execute("in")).toBeNull();
  });
});

describe("TestAllWorkflowExecutesDecorated", () => {
  it("test_every_workflow_execute_publishes_policy", () => {
    const agents = [
      DAGAgent,
      DebateAgent,
      LoopAgent,
      ParallelAgent,
      PlannerAgent,
      ReflectionAgent,
      RouterAgent,
      ScatterAgent,
      SequentialAgent,
      SupervisedSequentialAgent,
    ];
    for (const cls of agents) {
      const execute = cls.prototype.execute as unknown as Record<symbol, unknown>;
      expect(execute[PUBLISHES_ACTIVE_POLICY], `${cls.name}.execute() is not wrapped`).toBe(true);
    }
  });
});
