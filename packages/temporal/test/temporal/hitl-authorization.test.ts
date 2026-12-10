// Ported from tests/unit/test_hitl_approver_authorization.py @ continuum 2.1.0 (fa2f7de)
// TestApprovalAuthorizationWorkflow: the full AgentWorkflow under the time-skipping test server.
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundleWithSourceMap } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ApprovalStep,
  getPendingApprovalsQuery,
  getStatusQuery,
  submitApprovalSignal,
  WorkflowInput,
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

interface Attempt {
  decided_by: string;
  decision: string;
  expect_pending_after: boolean;
}

/** Start an approval-only workflow, send `attempts` in order and return its WorkflowResult. */
async function runScenario(approvers: string[], attempts: Attempt[]): Promise<WorkflowResult> {
  const taskQueue = "hitl-auth-test";
  const step = ApprovalStep.parse({ description: "approve", approvers, timeout: 3600 });
  const input = WorkflowInput.parse({ steps: [step], initial_input: "payload" });
  const activities = {
    send_notification_activity: async () => null,
    run_agent_activity: async () => agentResult(""),
  };
  return withWorker(env, workflowBundle, taskQueue, activities, async () => {
    const handle = await env.client.workflow.start("AgentWorkflow", {
      args: [input],
      workflowId: `hitl-auth-${crypto.randomUUID().slice(0, 8)}`,
      taskQueue,
    });
    let requestId: string | undefined;
    for (let i = 0; i < 50 && requestId === undefined; i++) {
      const pending = await handle.query(getPendingApprovalsQuery);
      requestId = pending[0]?.request_id as string | undefined;
      if (requestId === undefined) await new Promise((r) => setTimeout(r, 100));
    }
    expect(requestId, "approval step never became pending").toBeDefined();

    for (const a of attempts) {
      await handle.signal(submitApprovalSignal, {
        request_id: requestId,
        decision: a.decision,
        decided_by: a.decided_by,
      });
      if (a.expect_pending_after) {
        const status = await handle.query(getStatusQuery);
        expect(
          status.status,
          `unauthorized decision by ${a.decided_by} should leave the step pending`,
        ).toBe("waiting_for_approval");
      }
    }
    return (await handle.result()) as WorkflowResult;
  });
}

describe("TestApprovalAuthorizationWorkflow", () => {
  it("test_unauthorized_then_authorized", async () => {
    const result = await runScenario(
      ["alice"],
      [
        { decided_by: "mallory", decision: "approved", expect_pending_after: true },
        { decided_by: "alice", decision: "approved", expect_pending_after: false },
      ],
    );
    expect(result.status).toBe("completed");
    expect(result.approval_decisions.map((d) => d.decided_by)).toEqual(["alice"]);
  });

  it("test_authorized_rejection_is_honored", async () => {
    const result = await runScenario(
      ["alice"],
      [{ decided_by: "alice", decision: "rejected", expect_pending_after: false }],
    );
    expect(result.status).toBe("rejected");
  });

  it("test_empty_approvers_accepts_anyone", async () => {
    const result = await runScenario(
      [],
      [{ decided_by: "anyone", decision: "approved", expect_pending_after: false }],
    );
    expect(result.status).toBe("completed");
  });
});
