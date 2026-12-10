// TS-only: the Sequential, Loop and Parallel workflow states driven through a fake runtime (port
// gaps listed in spec 07 WP5): happy paths, approval gates, termination, merges, cancel.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  LoopWorkflowInput,
  LoopWorkflowState,
  mergeAgentOutputs,
  ParallelWorkflowInput,
  ParallelWorkflowState,
  SequentialWorkflowInput,
  SequentialWorkflowState,
} from "../../../src/index.js";
import { agentResult, fakeRuntime, settle } from "./fake-runtime.js";

const RUNS = { numRuns: 25 };
const FIXED = {
  startToCloseTimeout: 300_000,
  retry: {
    maximumAttempts: 3,
    initialInterval: "1s",
    backoffCoefficient: 2,
    maximumInterval: "60s",
  },
  heartbeatTimeout: "60s",
};
const name = fc.stringMatching(/^[a-z]{1,6}$/);
const content = fc.string({ maxLength: 10 });
const decide = (rid: string, decision: string) => ({ request_id: rid, decision, decided_by: "x" });

describe("SequentialAgentWorkflow", () => {
  it("runs the agents in order, chaining the last non-empty output", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(name, content), { minLength: 1, maxLength: 5 }),
        content,
        async (pairs, initial) => {
          const outs = pairs.map(([, o]) => o);
          const rt = fakeRuntime({ run_agent_activity: () => agentResult(outs.shift() ?? "") });
          const wf = new SequentialWorkflowState(rt);
          const r = await wf.run(
            SequentialWorkflowInput.parse({
              agent_names: pairs.map(([n]) => n),
              initial_input: initial,
            }),
          );
          let last = initial;
          pairs.forEach(([n, o], i) => {
            expect(rt.calls[i]).toMatchObject({
              arg: { agent_name: n, input: last },
              options: FIXED,
            });
            if (o) last = o;
          });
          expect(r).toMatchObject({ status: "completed", content: last, error: null });
          // Python never sets "completed" on this workflow's own status.
          expect(wf.getStatus()).toEqual({ status: "running", completed_steps: pairs.length });
        },
      ),
      RUNS,
    );
  });

  it("gates every step after the first behind an approval", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("approved", "rejected"), async (d) => {
        const rt = fakeRuntime({
          run_agent_activity: (p) => agentResult(`by ${p.agent_name}`),
          send_notification_activity: () => null,
        });
        const wf = new SequentialWorkflowState(rt);
        const run = wf.run(
          SequentialWorkflowInput.parse({
            agent_names: ["a", "b"],
            initial_input: "in",
            approval_between_steps: true,
          }),
        );
        await settle();
        const [info] = wf.getPendingApprovals();
        expect(info).toEqual({
          request_id: expect.stringMatching(/^seq-approval-[0-9a-f]{12}$/),
          workflow_id: "wf-1",
          step_index: 1,
          description: "Approve before running b",
          context: "by a",
          timeout: 86400,
        });
        expect(wf.getStatus().status).toBe("waiting_for_approval");
        // No request-id check (quirk e): any decision answers the gate.
        wf.submitApproval(decide("anything", d));
        const r = await run;
        expect(r.status).toBe(d === "approved" ? "completed" : "rejected");
        expect(r.content).toBe(d === "approved" ? "by b" : "by a");
        expect(r.approval_decisions).toHaveLength(1);
      }),
      { numRuns: 4 },
    );
  });

  it("a gate that times out rejects", async () => {
    const rt = fakeRuntime({
      run_agent_activity: () => agentResult("x"),
      send_notification_activity: () => null,
    });
    const wf = new SequentialWorkflowState(rt);
    const run = wf.run(
      SequentialWorkflowInput.parse({
        agent_names: ["a", "b"],
        initial_input: "in",
        approval_between_steps: true,
        approval_timeout: 5,
      }),
    );
    await settle();
    rt.advance(5_000);
    expect((await run).status).toBe("rejected");
    expect(wf.getPendingApprovals()).toEqual([]);
  });

  it("cancel_workflow returns cancelled before the next agent", async () => {
    const rt = fakeRuntime({
      run_agent_activity: () => {
        wf.cancelWorkflow();
        return agentResult("one");
      },
    });
    const wf = new SequentialWorkflowState(rt);
    const r = await wf.run(
      SequentialWorkflowInput.parse({ agent_names: ["a", "b"], initial_input: "in" }),
    );
    expect(r).toMatchObject({ status: "cancelled", content: "one", approval_decisions: [] });
  });
});

describe("LoopAgentWorkflow", () => {
  it("stops at the termination phrase (any case) or after max_iterations", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(content, { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 6 }),
        async (outs, max) => {
          const queue = [...outs];
          const rt = fakeRuntime({ run_agent_activity: () => agentResult(queue.shift() ?? "") });
          const wf = new LoopWorkflowState(rt);
          const r = await wf.run(
            LoopWorkflowInput.parse({
              agent_name: "w",
              initial_input: "go",
              termination_phrase: "Done",
            }),
          );
          const r2 = await new LoopWorkflowState(
            fakeRuntime({ run_agent_activity: () => agentResult("x") }),
          ).run(
            LoopWorkflowInput.parse({ agent_name: "w", initial_input: "go", max_iterations: max }),
          );
          expect(r2.step_results).toHaveLength(max);
          const stop = outs.findIndex((o) => o.toLowerCase().includes("done"));
          const n = stop === -1 ? 10 : stop + 1; // default max_iterations
          expect(r.step_results).toHaveLength(n);
          expect(r.status).toBe("completed");
          expect(wf.getStatus()).toEqual({ status: "completed", iteration: n, completed_steps: n });
          expect(rt.calls.every((c) => c.arg.agent_name === "w")).toBe(true);
        },
      ),
      RUNS,
    );
  });

  it("asks for approval from the second iteration on", async () => {
    const rt = fakeRuntime({
      run_agent_activity: () => agentResult("again"),
      send_notification_activity: () => null,
    });
    const wf = new LoopWorkflowState(rt);
    const run = wf.run(
      LoopWorkflowInput.parse({
        agent_name: "w",
        initial_input: "go",
        max_iterations: 3,
        approval_per_iteration: true,
      }),
    );
    for (const i of [1, 2]) {
      await settle();
      const [info] = wf.getPendingApprovals();
      expect(info).toMatchObject({ step_index: i, description: `Approve iteration ${i + 1} of w` });
      expect(info?.request_id).toMatch(/^loop-approval-[0-9a-f]{12}$/);
      wf.submitApproval(decide(info?.request_id as string, "approved"));
    }
    const r = await run;
    expect(r).toMatchObject({ status: "completed", content: "again" });
    expect(r.approval_decisions).toHaveLength(2);
  });
});

describe("ParallelAgentWorkflow", () => {
  it("runs every agent on the initial input and merges by strategy", async () => {
    const strategy = fc.constantFrom("structured", "first_success", "concatenate", "other");
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(name, content), { minLength: 1, maxLength: 5 }),
        strategy,
        fc.integer({ min: 1, max: 900 }),
        async (pairs, merge, timeout) => {
          const outs = pairs.map(([, o]) => o);
          const rt = fakeRuntime({ run_agent_activity: () => agentResult(outs.shift() ?? "") });
          const wf = new ParallelWorkflowState(rt);
          const names = pairs.map(([n]) => n);
          const r = await wf.run(
            ParallelWorkflowInput.parse({
              agent_names: names,
              initial_input: "in",
              merge_strategy: merge,
              timeout_per_agent: timeout,
            }),
          );
          expect(rt.calls.map((c) => c.arg.input)).toEqual(names.map(() => "in"));
          expect(rt.calls[0]?.options).toEqual({ ...FIXED, startToCloseTimeout: timeout * 1000 });
          expect(r.status).toBe("completed");
          expect(r.content).toBe(mergeAgentOutputs(names, merge, r.step_results));
          expect(r.approval_decisions).toEqual([]);
          expect(wf.getStatus()).toEqual({ status: "completed" });
        },
      ),
      RUNS,
    );
  });
});
