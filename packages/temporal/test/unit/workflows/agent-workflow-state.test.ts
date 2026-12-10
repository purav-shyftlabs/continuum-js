// Ported from tests/unit/temporal/test_tool_approval_workflow.py @ continuum 2.1.0 (fa2f7de)
// Python built the workflow with AgentWorkflow.__new__; TS drives the pure AgentWorkflowState.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentWorkflowState, ApprovalDecision } from "../../../src/index.js";

const RUNS = { numRuns: 30 };
const silent = { warning: () => {} };
const workflow = (): AgentWorkflowState => new AgentWorkflowState({ logger: silent });
const decision = (requestId: string, d = "approved", by = "alice"): ApprovalDecision =>
  ApprovalDecision.parse({ request_id: requestId, decision: d, decided_by: by });

const id = fc.string({ minLength: 1, maxLength: 12 });
const text = fc.string({ maxLength: 24 });
const people = fc.uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), {
  minLength: 1,
  maxLength: 5,
});
/** A non-empty allow-list, someone on it and someone not on it. */
const roster = people.chain((list) =>
  fc.tuple(
    fc.constant(list),
    fc.constantFrom(...list),
    fc.string({ minLength: 1, maxLength: 8 }).filter((s) => !list.includes(s)),
  ),
);

describe("TestRegisteringAnAdHocApproval", () => {
  it("test_a_request_becomes_visible_to_reviewers", () => {
    fc.assert(
      fc.property(id, text, text, people, (rid, tool, args, approvers) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: tool, context: args, approvers });
        const pending = wf.getPendingApprovals();
        expect(pending).toHaveLength(1);
        // The reviewer view, in Python's key order: no step_index, no timeout, no status.
        expect(pending[0]).toEqual({
          request_id: rid,
          workflow_id: "",
          description: tool,
          context: args,
          approvers,
        });
        expect(Object.keys(pending[0] ?? {})).toEqual([
          "request_id",
          "workflow_id",
          "description",
          "context",
          "approvers",
        ]);
      }),
      RUNS,
    );
  });

  it("test_the_arguments_travel_with_it", () => {
    fc.assert(
      fc.property(id, fc.jsonValue(), (rid, args) => {
        const wf = workflow();
        const context = JSON.stringify(args);
        wf.requestToolApproval({ request_id: rid, description: "transfer_funds", context });
        expect(wf.getPendingApprovals()[0]?.context).toBe(context);
      }),
      RUNS,
    );
  });

  it("test_two_requests_coexist", () => {
    fc.assert(
      fc.property(fc.uniqueArray(id, { minLength: 2, maxLength: 6 }), (ids) => {
        const wf = workflow();
        for (const rid of ids) wf.requestToolApproval({ request_id: rid, description: "t" });
        expect(wf.getPendingApprovals().map((p) => p.request_id)).toEqual(ids);
      }),
      RUNS,
    );
  });

  it("test_a_duplicate_id_does_not_double_register", () => {
    fc.assert(
      fc.property(id, fc.integer({ min: 2, max: 5 }), (rid, times) => {
        const wf = workflow();
        for (let i = 0; i < times; i++)
          wf.requestToolApproval({ request_id: rid, description: "t" });
        expect(wf.getPendingApprovals()).toHaveLength(1);
      }),
      RUNS,
    );
  });
});

describe("TestReadingTheDecisionBack", () => {
  it("test_unanswered_reads_as_pending", () => {
    fc.assert(
      fc.property(id, (rid) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t" });
        expect(wf.getApprovalDecision(rid)).toEqual({ status: "pending" });
      }),
      RUNS,
    );
  });

  it("test_an_approval_is_readable", () => {
    fc.assert(
      fc.property(id, roster, (rid, [approvers, who]) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t", approvers });
        wf.submitApproval(decision(rid, "approved", who));
        expect(wf.getApprovalDecision(rid)).toEqual({
          status: "approved",
          decided_by: who,
          reason: null,
        });
      }),
      RUNS,
    );
  });

  it("test_a_rejection_is_readable", () => {
    fc.assert(
      fc.property(id, roster, (rid, [approvers, who]) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t", approvers });
        wf.submitApproval(decision(rid, "rejected", who));
        expect(wf.getApprovalDecision(rid).status).toBe("rejected");
      }),
      RUNS,
    );
  });

  it("test_an_unknown_id_reads_as_unknown_not_approved", () => {
    fc.assert(
      fc.property(fc.uniqueArray(id, { minLength: 1, maxLength: 4 }), id, (known, asked) => {
        fc.pre(!known.includes(asked));
        const wf = workflow();
        for (const rid of known) wf.requestToolApproval({ request_id: rid, description: "t" });
        expect(wf.getApprovalDecision(asked)).toEqual({ status: "unknown" });
      }),
      RUNS,
    );
  });

  it("test_an_answered_request_leaves_the_pending_list", () => {
    fc.assert(
      fc.property(id, roster, (rid, [approvers, who]) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t", approvers });
        wf.submitApproval(decision(rid, "approved", who));
        expect(wf.getPendingApprovals()).toEqual([]);
      }),
      RUNS,
    );
  });
});

describe("TestTheAnswerIsValidated", () => {
  it("test_an_unauthorized_approver_is_refused", () => {
    fc.assert(
      fc.property(id, roster, (rid, [approvers, , outsider]) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t", approvers });
        wf.submitApproval(decision(rid, "approved", outsider));
        expect(wf.getApprovalDecision(rid)).toEqual({ status: "pending" });
        expect(wf.getPendingApprovals()).toHaveLength(1);
        // Refused tool approvals are logged, not recorded as unauthorized step attempts.
        expect(wf.approvalDecisions).toEqual([]);
        expect(wf.pendingDecision).toBeNull();
      }),
      RUNS,
    );
  });

  it("test_an_empty_approver_list_accepts_anyone", () => {
    fc.assert(
      fc.property(id, fc.string(), (rid, anyone) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t" });
        wf.submitApproval(decision(rid, "approved", anyone));
        expect(wf.getApprovalDecision(rid).status).toBe("approved");
      }),
      RUNS,
    );
  });

  it("test_a_decision_for_another_request_is_ignored", () => {
    fc.assert(
      fc.property(fc.uniqueArray(id, { minLength: 2, maxLength: 2 }), ([a, b]) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: a, description: "t1" });
        wf.requestToolApproval({ request_id: b, description: "t2" });
        wf.submitApproval(decision(a as string, "approved", "alice"));
        expect(wf.getApprovalDecision(a as string).status).toBe("approved");
        expect(wf.getApprovalDecision(b as string)).toEqual({ status: "pending" });
      }),
      RUNS,
    );
  });

  it("test_the_planned_approval_step_still_receives_its_decision", () => {
    fc.assert(
      fc.property(id, (rid) => {
        const wf = workflow();
        wf.submitApproval(decision(rid, "approved", "alice"));
        expect(wf.pendingDecision?.request_id).toBe(rid);
      }),
      RUNS,
    );
  });
});

describe("TestAMalformedSignalCannotWedgeTheWorkflow", () => {
  it("test_a_signal_with_no_payload_is_ignored_not_raised", () => {
    const wf = workflow();
    wf.requestToolApproval({ request_id: "tool-1", description: "t" });
    expect(() => wf.submitApproval()).not.toThrow(); // the empty Data field, verbatim
    expect(wf.getApprovalDecision("tool-1")).toEqual({ status: "pending" });
  });

  it("test_a_null_payload_is_ignored", () => {
    const wf = workflow();
    wf.submitApproval(null);
    expect(wf.pendingDecision).toBeNull();
  });

  it("test_a_payload_missing_fields_is_ignored", () => {
    // Any payload lacking one of request_id, decision, decided_by (or of the wrong type) is dropped.
    const partial = fc
      .record(
        { request_id: fc.anything(), decision: fc.anything(), decided_by: fc.anything() },
        { requiredKeys: [] },
      )
      .filter(
        (p) =>
          !(["request_id", "decision", "decided_by"] as const).every(
            (k) => typeof p[k] === "string",
          ),
      );
    fc.assert(
      fc.property(fc.oneof(partial, fc.anything()), (payload) => {
        fc.pre(!ApprovalDecision.safeParse(payload).success);
        const wf = workflow();
        expect(() => wf.submitApproval(payload)).not.toThrow();
        expect(wf.pendingDecision).toBeNull();
      }),
      RUNS,
    );
  });

  it("test_a_real_decision_still_lands_after_a_junk_one", () => {
    fc.assert(
      fc.property(id, fc.anything(), (rid, junk) => {
        fc.pre(!ApprovalDecision.safeParse(junk).success);
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t", approvers: ["alice"] });
        wf.submitApproval(junk);
        wf.submitApproval(decision(rid, "approved", "alice"));
        expect(wf.getApprovalDecision(rid).status).toBe("approved");
      }),
      RUNS,
    );
  });

  it("test_a_wrong_request_id_is_still_forwarded_not_swallowed", () => {
    fc.assert(
      fc.property(fc.uniqueArray(id, { minLength: 2, maxLength: 2 }), ([tool, other]) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: tool, description: "t" });
        wf.submitApproval(decision(other as string, "approved", "tom"));
        expect(wf.pendingDecision?.request_id).toBe(other);
        expect(wf.getApprovalDecision(tool as string)).toEqual({ status: "pending" });
      }),
      RUNS,
    );
  });
});

describe("TestTheDecisionRecordIsKept", () => {
  it("test_decisions_are_recorded_for_the_workflow_result", () => {
    fc.assert(
      fc.property(id, (rid) => {
        const wf = workflow();
        wf.requestToolApproval({ request_id: rid, description: "t" });
        wf.submitApproval(decision(rid, "approved", "alice"));
        expect(wf.approvalDecisions.map((d) => d.request_id)).toEqual([rid]);
      }),
      RUNS,
    );
  });
});
