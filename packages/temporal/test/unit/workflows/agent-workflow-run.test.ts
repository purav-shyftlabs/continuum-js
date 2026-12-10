// TS-only: AgentWorkflowState.run driven through a fake runtime (port gaps listed in spec 07 WP5):
// agent/parallel/conditional/wait steps, approvals, upfront validation, cancel, failures.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowState,
  mergeParallelResults,
  TRUTHY_CONDITIONS,
  WorkflowInput,
  type WorkflowResult,
} from "../../../src/index.js";
import {
  type Activity,
  agentResult,
  FakeCancellation,
  fakeRuntime,
  settle,
} from "./fake-runtime.js";

const RUNS = { numRuns: 25 };
const RETRY = { initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "60s" };
const content = fc.string({ maxLength: 10 });
const name = fc.stringMatching(/^[a-z]{1,6}$/);

function setup(activities: Record<string, Activity> = {}) {
  const rt = fakeRuntime({ send_notification_activity: () => null, ...activities });
  return { rt, wf: new AgentWorkflowState(rt) };
}

const input = (steps: Record<string, unknown>[], initial = "start"): WorkflowInput =>
  WorkflowInput.parse({ steps, initial_input: initial, session_id: "s", user_id: "u" });

/** Every WorkflowResult key is present (pydantic_data_converter parity). */
const fullResult = (r: WorkflowResult): void =>
  expect(Object.keys(r).sort()).toEqual(
    ["approval_decisions", "content", "error", "status", "step_results"].sort(),
  );

describe("agent steps", () => {
  it("run in order, chain outputs and keep the last non-empty one", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ agent: name, input: fc.option(content), out: content }), {
          minLength: 1,
          maxLength: 5,
        }),
        content,
        async (steps, initial) => {
          const outs = steps.map((s) => s.out);
          const { rt, wf } = setup({ run_agent_activity: () => agentResult(outs.shift() ?? "") });
          const result = await wf.run(
            input(
              steps.map((s) => ({
                type: "agent",
                agent_name: s.agent,
                input: s.input,
                retries: 0,
              })),
              initial,
            ),
          );
          let last = initial;
          steps.forEach((s, i) => {
            const call = rt.calls[i];
            expect(call?.arg).toMatchObject({ agent_name: s.agent, input: s.input || last });
            expect(call?.arg).toMatchObject({ session_id: "s", user_id: "u", tags: [] });
            // retries=0 is passed through: unlimited attempts in Temporal (quirk j).
            expect(call?.options).toEqual({
              startToCloseTimeout: 300_000,
              retry: { maximumAttempts: 0, ...RETRY },
              heartbeatTimeout: "60s",
            });
            if (s.out) last = s.out;
          });
          expect(result.status).toBe("completed");
          expect(result.content).toBe(last || null);
          expect(result.step_results).toHaveLength(steps.length);
          fullResult(result);
          expect(wf.getStatus()).toMatchObject({ status: "completed", total_steps: steps.length });
        },
      ),
      RUNS,
    );
  });

  it("a failing activity fails the run with its message; cancellation propagates", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1 }), async (msg) => {
        const { wf } = setup({
          run_agent_activity: () => {
            throw new Error(msg);
          },
        });
        const r = await wf.run(input([{ type: "agent", agent_name: "a" }]));
        expect(r).toMatchObject({ status: "failed", content: "start", error: msg });
        expect(wf.status).toBe("failed");
      }),
      RUNS,
    );
    const { wf } = setup({
      run_agent_activity: () => {
        throw new FakeCancellation("cancelled");
      },
    });
    await expect(wf.run(input([{ type: "agent", agent_name: "a" }]))).rejects.toThrow(
      FakeCancellation,
    );
  });
});

describe("upfront validation", () => {
  const good = fc.constantFrom<Record<string, unknown>>(
    { type: "agent", agent_name: "a" },
    { type: "wait", duration_seconds: 5 },
  );
  const bad = fc.oneof(
    fc.record({
      type: fc
        .string()
        .filter((t) => !["agent", "approval", "parallel", "conditional", "wait"].includes(t)),
    }),
    fc.constant<Record<string, unknown>>({ agent_name: "no type" }),
    fc.constant<Record<string, unknown>>({ type: "agent" }),
    fc.constant<Record<string, unknown>>({ type: "wait", duration_seconds: 0 }),
  );

  it("fails before any step runs, naming the bad step", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(good, { maxLength: 3 }),
        bad,
        fc.array(good, { maxLength: 3 }),
        async (pre, b, post) => {
          const { rt, wf } = setup({ run_agent_activity: () => agentResult("x") });
          const r = await wf.run(input([...pre, b, ...post]));
          expect(r.status).toBe("failed");
          expect(r.content).toBeNull();
          expect(r.step_results).toEqual([]);
          expect(r.error?.startsWith(`Step ${pre.length} validation failed: `)).toBe(true);
          if (!("type" in b))
            expect(r.error).toBe(`Step ${pre.length} validation failed: Unknown step type: None`);
          expect(rt.calls).toEqual([]);
          expect(rt.sleeps).toEqual([]);
        },
      ),
      RUNS,
    );
  });
});

describe("parallel, conditional and wait steps", () => {
  it("a parallel step runs every agent with its own options and merges", async () => {
    const strategy = fc.constantFrom("structured", "first_success", "concatenate");
    const agent = fc.record({ name, out: content, timeout: fc.integer({ min: 1, max: 900 }) });
    await fc.assert(
      fc.asyncProperty(
        fc.array(agent, { minLength: 1, maxLength: 4 }),
        strategy,
        async (agents, merge) => {
          const outs = new Map(agents.map((a) => [a.name, a.out]));
          const { rt, wf } = setup({
            run_agent_activity: (p) =>
              agentResult(outs.get(p.agent_name as string) ?? "", { agents_used: [p.agent_name] }),
          });
          const steps = agents.map((a) => ({ agent_name: a.name, timeout: a.timeout }));
          const r = await wf.run(
            input([{ type: "parallel", agents: steps, merge_strategy: merge }]),
          );
          expect(rt.calls.map((c) => c.options.startToCloseTimeout)).toEqual(
            agents.map((a) => a.timeout * 1000),
          );
          const expected = mergeParallelResults(merge, r.step_results, "start");
          expect(r.content).toBe(expected || null);
        },
      ),
      RUNS,
    );
  });

  it("a conditional step takes if_true exactly for the truthy answers", async () => {
    const truthy = fc.constantFrom(...TRUTHY_CONDITIONS).map((w) => ` ${w.toUpperCase()}\n`);
    await fc.assert(
      fc.asyncProperty(fc.oneof(truthy, content), async (answer) => {
        const ran: string[] = [];
        const { wf } = setup({
          run_agent_activity: (p) => {
            ran.push(p.agent_name as string);
            return agentResult(p.agent_name === "cond" ? answer : "");
          },
        });
        await wf.run(
          input([
            {
              type: "conditional",
              condition_agent: "cond",
              if_true: [{ type: "agent", agent_name: "T" }],
              if_false: [{ type: "agent", agent_name: "F" }],
            },
          ]),
        );
        const isTrue = TRUTHY_CONDITIONS.has(answer.trim().toLowerCase());
        expect(ran).toEqual(["cond", isTrue ? "T" : "F"]);
      }),
      RUNS,
    );
  });

  it("a wait step sleeps for its duration", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 604800 }), { maxLength: 4 }),
        async (ds) => {
          const { rt, wf } = setup();
          const r = await wf.run(input(ds.map((d) => ({ type: "wait", duration_seconds: d }))));
          expect(rt.sleeps).toEqual(ds.map((d) => d * 1000));
          expect(r.status).toBe("completed");
        },
      ),
      RUNS,
    );
  });
});

describe("cancel_workflow", () => {
  it("ends the run as cancelled before the next step", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 3 }),
        async (n, extra) => {
          let calls = 0;
          const { wf } = setup({
            run_agent_activity: () => {
              calls += 1;
              if (calls === n) wf.cancelWorkflow();
              return agentResult(`out${calls}`);
            },
          });
          const steps = Array.from({ length: n + extra }, () => ({
            type: "agent",
            agent_name: "a",
          }));
          const r = await wf.run(input(steps));
          const status = extra > 0 ? "cancelled" : "completed";
          expect(r).toMatchObject({ status, content: `out${n}` });
          expect(r.step_results).toHaveLength(n);
        },
      ),
      RUNS,
    );
  });
});

describe("approval steps", () => {
  const approvalStep = (approvers: string[] = [], timeout = 3600) => ({
    type: "approval",
    description: "ok?",
    approvers,
    timeout,
  });

  async function waiting(approvers: string[] = [], timeout = 3600) {
    const s = setup({ run_agent_activity: () => agentResult("after") });
    const run = s.wf.run(
      input([approvalStep(approvers, timeout), { type: "agent", agent_name: "a" }]),
    );
    await settle();
    const pending = s.wf.getPendingApprovals();
    expect(pending).toHaveLength(1);
    return { ...s, run, rid: pending[0]?.request_id as string };
  }

  const decide = (rid: string, decision: string, by = "alice") => ({
    request_id: rid,
    decision,
    decided_by: by,
  });

  it("registers the request, notifies, then approves or rejects", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("approved", "rejected", "escalated"), async (d) => {
        const { rt, wf, run, rid } = await waiting(["alice"]);
        expect(rid).toMatch(/^approval-[0-9a-f]{12}$/);
        expect(Object.keys(wf.getPendingApprovals()[0] ?? {})).toEqual([
          "request_id",
          "workflow_id",
          "step_index",
          "description",
          "context",
          "approvers",
          "timeout",
        ]);
        expect(rt.calls[0]).toMatchObject({
          name: "send_notification_activity",
          arg: { type: "approval_required", payload: { request_id: rid, context: "start" } },
          options: { startToCloseTimeout: 30_000 },
        });
        expect(wf.getStatus().status).toBe("waiting_for_approval");
        wf.submitApproval(decide(rid, d));
        const r = await run;
        // An escalated decision is authorized but not approved (quirk c).
        expect(r.status).toBe(d === "approved" ? "completed" : "rejected");
        expect(r.approval_decisions.map((x) => x.decision)).toEqual([d]);
        expect(wf.getPendingApprovals()).toEqual([]);
      }),
      { numRuns: 6 },
    );
  });

  it("ignores mismatched and unauthorized decisions and keeps waiting", async () => {
    const { rt, wf, run, rid } = await waiting(["alice"]);
    // One decision slot, as in Python: let the workflow consume each signal before the next.
    wf.submitApproval(decide(`${rid}-other`, "approved"));
    await settle();
    wf.submitApproval(decide(rid, "approved", "mallory"));
    await settle();
    expect(wf.getStatus()).toMatchObject({
      status: "waiting_for_approval",
      unauthorized_attempts: [{ request_id: rid, decided_by: "mallory", decision: "approved" }],
    });
    expect(rt.logs).toContainEqual(
      `Approval decision request_id mismatch: expected '${rid}', got '${rid}-other'. Ignoring mismatched decision.`,
    );
    expect(rt.logs).toContainEqual(
      `Unauthorized approval attempt by 'mallory' for request '${rid}': not in approvers ['alice']. Ignoring.`,
    );
    wf.submitApproval(decide(rid, "approved"));
    expect((await run).status).toBe("completed");
  });

  it("times out after step.timeout and drops the request", async () => {
    const { rt, wf, run } = await waiting([], 60);
    rt.advance(60_000);
    const r = await run;
    expect(r.status).toBe("timed_out");
    expect(wf.getPendingApprovals()).toEqual([]);
  });

  it("a cancel during the wait ends the run as rejected (quirk a)", async () => {
    const { wf, run } = await waiting();
    wf.cancelWorkflow();
    const r = await run;
    expect(r.status).toBe("rejected");
    expect(wf.getPendingApprovals()).toHaveLength(1);
  });

  it("a failed notification is logged and the approval still works", async () => {
    const rt = fakeRuntime({
      send_notification_activity: () => {
        throw new Error("smtp down");
      },
    });
    const wf = new AgentWorkflowState(rt);
    const run = wf.run(input([approvalStep()]));
    await settle();
    const rid = wf.getPendingApprovals()[0]?.request_id as string;
    expect(rt.logs).toContainEqual(
      `Notification activity failed for approval ${rid}: smtp down. Workflow continues without notification.`,
    );
    wf.submitApproval(decide(rid, "approved", "anyone"));
    expect((await run).status).toBe("completed");
  });
});
