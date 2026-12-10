// TS-only (spec 07 WP5): the four workflows on a real worker under the time-skipping test server,
// replay determinism of a recorded AgentWorkflow history, and the bundle having no Node modules.
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cancelWorkflowSignal,
  getPendingApprovalsQuery,
  mergeAgentOutputs,
  mergeParallelResults,
  submitApprovalSignal,
  type WorkflowResult,
} from "../../src/index.js";
import { agentResult, bundle, startEnv, withWorker } from "./env.js";

let env: TestWorkflowEnvironment;
let workflowBundle: WorkflowBundleWithSourceMap;

beforeAll(async () => {
  [env, workflowBundle] = await Promise.all([startEnv(), bundle()]);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

/** Echo agent: `<agent>(<input>)`, reporting itself in agents_used. */
const activities = {
  run_agent_activity: async (p: { agent_name: string; input: string }) =>
    agentResult(p.agent_name === "cond" ? " Yes " : `${p.agent_name}(${p.input})`, [p.agent_name]),
  send_notification_activity: async () => null,
};

let n = 0;
async function start(type: string, arg: unknown, taskQueue: string) {
  n += 1;
  return env.client.workflow.start(type, {
    args: [arg],
    workflowId: `wf-${n}-${Date.now()}`,
    taskQueue,
  });
}

const STEPS = [
  { type: "agent", agent_name: "a" },
  { type: "wait", duration_seconds: 3600 },
  {
    type: "parallel",
    merge_strategy: "structured",
    agents: [{ agent_name: "p" }, { agent_name: "p" }, { agent_name: "7" }],
  },
  {
    type: "conditional",
    condition_agent: "cond",
    if_true: [{ type: "agent", agent_name: "t" }],
    if_false: [{ type: "agent", agent_name: "f" }],
  },
  { type: "approval", description: "ok?", approvers: [], timeout: 86400 },
];

describe("workflows on a worker", () => {
  it("AgentWorkflow runs every step type, and its history replays deterministically", async () => {
    const { result, history, workflowId } = await withWorker(
      env,
      workflowBundle,
      "wp5-agent",
      activities,
      async () => {
        const h = await start("AgentWorkflow", { steps: STEPS, initial_input: "in" }, "wp5-agent");
        let pending: Record<string, unknown>[] = [];
        while (pending.length === 0) {
          pending = await h.query(getPendingApprovalsQuery);
          // Time skips only while a result is awaited: move it past the wait step by hand.
          if (pending.length === 0) await env.sleep("10m");
        }
        await h.signal(submitApprovalSignal, {
          request_id: pending[0]?.request_id,
          decision: "approved",
          decided_by: "x",
        });
        return {
          result: (await h.result()) as WorkflowResult,
          history: await h.fetchHistory(),
          workflowId: h.workflowId,
        };
      },
    );
    const merged = mergeParallelResults("structured", result.step_results.slice(1, 4), "a(in)");
    expect(merged).toBe('{"p": "p(a(in))", "p_1": "p(a(in))", "7": "7(a(in))"}');
    expect(result).toMatchObject({ status: "completed", content: `t(${merged})`, error: null });
    expect(result.step_results).toHaveLength(6);
    expect(result.approval_decisions).toHaveLength(1);
    await Worker.runReplayHistory({ workflowBundle }, history, workflowId);
  });

  it("Sequential, Parallel and Loop complete; cancel ends a gated Sequential run", async () => {
    await withWorker(env, workflowBundle, "wp5-conv", activities, async () => {
      const seq = (await (
        await start(
          "SequentialAgentWorkflow",
          { agent_names: ["a", "b"], initial_input: "in" },
          "wp5-conv",
        )
      ).result()) as WorkflowResult;
      expect(seq).toMatchObject({ status: "completed", content: "b(a(in))" });

      const names = ["x", "y", "x"];
      const par = (await (
        await start(
          "ParallelAgentWorkflow",
          { agent_names: names, initial_input: "in", merge_strategy: "structured" },
          "wp5-conv",
        )
      ).result()) as WorkflowResult;
      expect(par.content).toBe(mergeAgentOutputs(names, "structured", par.step_results));
      expect(par.content).toBe("{'x': 'x(in)', 'y': 'y(in)'}");

      const loop = (await (
        await start(
          "LoopAgentWorkflow",
          { agent_name: "w", initial_input: "in", max_iterations: 3 },
          "wp5-conv",
        )
      ).result()) as WorkflowResult;
      expect(loop).toMatchObject({ status: "completed", content: "w(w(w(in)))" });

      const gated = await start(
        "SequentialAgentWorkflow",
        {
          agent_names: ["a", "b"],
          initial_input: "in",
          approval_between_steps: true,
        },
        "wp5-conv",
      );
      while ((await gated.query(getPendingApprovalsQuery)).length === 0) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await gated.signal(cancelWorkflowSignal);
      // A cancel during the gate reads as "not approved" (Python parity).
      expect(((await gated.result()) as WorkflowResult).status).toBe("rejected");
    });
  });

  it("the bundle contains no Node built-in modules", () => {
    expect(workflowBundle.code.length).toBeGreaterThan(0);
    // bundleWorkflowCode refuses disallowed modules; also make sure none is left as an import.
    expect(workflowBundle.code).not.toMatch(/require\(["']node:|from ["']node:/);
  });
});
