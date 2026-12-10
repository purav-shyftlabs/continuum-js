// Ported from tests/unit/test_hitl_approver_authorization.py @ continuum 2.1.0 (fa2f7de)
// The pure predicate class only (07-WP4); the source-text and workflow classes are 07-WP5.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ApprovalDecision, ApprovalStep, isAuthorized } from "../../src/types/index.js";

const step = (approvers: string[]): ApprovalStep =>
  ApprovalStep.parse({ description: "approve the thing", approvers });

const decision = (decidedBy: string, d = "approved"): ApprovalDecision =>
  ApprovalDecision.parse({ request_id: "approval-123", decision: d, decided_by: decidedBy });

const approvers = fc.uniqueArray(fc.string(), { minLength: 1, maxLength: 6 });
/** A non-empty allow-list plus a person who is not on it. */
const outsider = approvers.chain((list) =>
  fc.tuple(
    fc.constant(list),
    fc.string().filter((s) => !list.includes(s)),
  ),
);

describe("TestIsAuthorizedPredicate", () => {
  it("test_listed_approver_is_authorized", () => {
    fc.assert(
      fc.property(
        approvers.chain((list) => fc.tuple(fc.constant(list), fc.constantFrom(...list))),
        ([list, who]) => {
          expect(isAuthorized(step(list), decision(who))).toBe(true);
        },
      ),
    );
  });

  it("test_non_approver_is_denied", () => {
    fc.assert(
      fc.property(outsider, ([list, who]) => {
        // This is the vulnerability: the outsider is not on the list.
        expect(isAuthorized(step(list), decision(who))).toBe(false);
      }),
    );
  });

  it("test_empty_approvers_allows_anyone", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (who, d) => {
        // Back-compat: an unset approvers list means "unrestricted".
        expect(isAuthorized(step([]), decision(who, d))).toBe(true);
      }),
    );
  });

  it("test_non_approver_cannot_reject_either", () => {
    fc.assert(
      fc.property(outsider, ([list, who]) => {
        expect(isAuthorized(step(list), decision(who, "rejected"))).toBe(false);
      }),
    );
  });

  it("test_listed_approver_may_reject", () => {
    fc.assert(
      fc.property(
        approvers.chain((list) => fc.tuple(fc.constant(list), fc.constantFrom(...list))),
        ([list, who]) => {
          expect(isAuthorized(step(list), decision(who, "rejected"))).toBe(true);
        },
      ),
    );
  });

  it("test_escalation_to_unlisted_person_is_allowed", () => {
    fc.assert(
      fc.property(outsider, ([list, who]) => {
        // Escalation re-routes approval to a new person; it is not itself an approval.
        expect(isAuthorized(step(list), decision(who, "escalated"))).toBe(true);
      }),
    );
  });
});
