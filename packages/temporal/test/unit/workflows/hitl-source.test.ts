// Ported from tests/unit/test_hitl_approver_authorization.py @ continuum 2.1.0 (fa2f7de)
// TestApprovalStepEnforcesAuthorization: inspect.getsource(AgentWorkflow._run_approval_step) becomes
// the text of AgentWorkflowState.runApprovalStep. The workflow class runs in test/temporal.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The source of `runApprovalStep`, up to the next method's doc comment. */
function approvalStepSource(): string {
  const file = readFileSync(
    new URL("../../../src/workflows/agent-workflow-state.ts", import.meta.url),
    "utf8",
  );
  const start = file.indexOf("async runApprovalStep(");
  expect(start).toBeGreaterThan(-1);
  const end = file.indexOf("\n  /**", start);
  return file.slice(start, end);
}

describe("TestApprovalStepEnforcesAuthorization", () => {
  it("test_calls_authorization_predicate", () => {
    expect(
      approvalStepSource(),
      "runApprovalStep must call isAuthorized() to enforce the approvers list",
    ).toContain("isAuthorized(step, candidate)");
  });

  it("test_unauthorized_decision_does_not_fall_through", () => {
    // An unauthorized signal must be discarded and the step keep waiting: a wait LOOP.
    expect(approvalStepSource()).toContain("while (");
  });
});
