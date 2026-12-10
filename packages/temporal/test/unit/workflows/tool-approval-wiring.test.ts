// Ported from tests/unit/agent/test_tool_approval_wiring.py @ continuum 2.1.0 (fa2f7de)
// The two AgentWorkflow cases of TestTheTemporalRouteIsNowAvailable (07-WP5). The adapter case is
// 07-WP6 and the rest of the file is the agent group's (01-WP3).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgentWorkflowState } from "../../../src/index.js";

const read = (file: string): string =>
  readFileSync(new URL(`../../../src/workflows/${file}`, import.meta.url), "utf8");

describe("TestTheTemporalRouteIsNowAvailable", () => {
  it("test_a_workflow_can_be_asked_to_register_an_approval", () => {
    expect(typeof AgentWorkflowState.prototype.requestToolApproval).toBe("function");
    expect(typeof AgentWorkflowState.prototype.getApprovalDecision).toBe("function");
    // And the workflow binds them to the Python signal/query names.
    const wf = read("agent-workflow.ts");
    expect(wf).toContain("setHandler(requestToolApprovalSignal");
    expect(wf).toContain("setHandler(getApprovalDecisionQuery");
  });

  it("test_one_signal_still_serves_both_kinds_of_approval", () => {
    const src = read("agent-workflow-state.ts") + read("agent-workflow.ts");
    expect(
      src.match(/^ {2}submitApproval\(/gm) ?? [],
      "a second decision-submission entry point appeared; the allow-list check can now be bypassed",
    ).toHaveLength(1);
    expect(src, "the shared authorization rule is no longer applied").toContain(
      "isAuthorized(step, decision)",
    );
  });
});
