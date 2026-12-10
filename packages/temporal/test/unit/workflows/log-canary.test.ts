// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
// TestApproverIdentity only (the temporal approver line, 07-WP5); the rest of the file is 01-WP5's.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentWorkflowState, ApprovalDecision } from "../../../src/index.js";
import { fakeRuntime } from "./fake-runtime.js";

const email = fc
  .tuple(fc.stringMatching(/^[a-z][a-z0-9]{2,10}$/), fc.constantFrom("clinic.example", "x.test"))
  .map(([user, host]) => `${user}@${host}`);

/** An unauthorized tool-approval attempt; returns the captured log lines. */
function attempt(actor: string, approvers: string[]): string[] {
  const rt = fakeRuntime();
  const wf = new AgentWorkflowState(rt);
  wf.requestToolApproval({ request_id: "req-1", description: "delete everything", approvers });
  const decision = ApprovalDecision.parse({
    request_id: "req-1",
    decision: "approve",
    decided_by: actor,
    reason: "ok",
  });
  expect(wf.resolveToolApproval(decision)).toBe(true);
  return rt.logs;
}

const unauthorized = fc
  .tuple(email, fc.uniqueArray(email, { minLength: 1, maxLength: 6 }))
  .filter(([actor, approvers]) => !approvers.includes(actor));

describe("TestApproverIdentity", () => {
  it("test_the_unauthorized_actor_is_named", () => {
    fc.assert(
      fc.property(unauthorized, ([actor, approvers]) => {
        const logged = attempt(actor, approvers);
        expect(logged.some((line) => line.includes(actor))).toBe(true);
      }),
      { numRuns: 30 },
    );
  });

  it("test_the_approver_roster_is_not_published", () => {
    fc.assert(
      fc.property(unauthorized, ([actor, approvers]) => {
        const logged = attempt(actor, approvers).join("\n");
        for (const approver of approvers) {
          if (!actor.includes(approver)) expect(logged).not.toContain(approver);
        }
      }),
      { numRuns: 30 },
    );
  });

  it("test_the_line_still_says_how_many_could_have_approved", () => {
    fc.assert(
      fc.property(unauthorized, ([actor, approvers]) => {
        const logged = attempt(actor, approvers);
        expect(logged.some((l) => l.includes(`${approvers.length} configured approvers`))).toBe(
          true,
        );
      }),
      { numRuns: 30 },
    );
  });
});
