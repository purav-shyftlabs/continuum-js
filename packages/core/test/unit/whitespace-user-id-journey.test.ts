// Ported from tests/unit/test_whitespace_user_id_journey.py @ continuum 2.1.0 (fa2f7de)
// 03-WP1 ports the sanitisation checkpoints (CLI strip, validate_user_id boundary, Auth0 pipe).
// Checkpoints 2-4 and test_guards_now_live_at_the_framework_boundaries exercise the session,
// agent and memory groups and are ported with them.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  InvalidIdentifierError,
  pyStrip,
  validateConversationId,
  validateUserId,
} from "../../src/index.js";

const WHITESPACE = fc
  .array(fc.constantFrom(" ", "\t", "\n", "\r", "\v", "\f"), { minLength: 1, maxLength: 6 })
  .map((a) => a.join("")); // what a user might accidentally type
const CLEAN_ID = fc.stringMatching(/^[a-z][a-z0-9]{0,15}$/);

describe("test_whitespace_user_id_journey", () => {
  describe("TestCheckpoint1_CLI", () => {
    /** Typing spaces and pressing Enter produces None — same as pressing Enter alone. */
    it("test_cli_strips_whitespace_to_none", () => {
      fc.assert(
        fc.property(WHITESPACE, (raw) => {
          expect(
            pyStrip(raw) || null,
            "CLI should convert whitespace-only input to None via .strip() or None",
          ).toBeNull();
        }),
      );
    });

    /** A proper user_id survives the strip. */
    it("test_cli_preserves_real_user_id", () => {
      fc.assert(
        fc.property(
          WHITESPACE,
          CLEAN_ID,
          WHITESPACE,
          (l, id, r) => (pyStrip(l + id + r) || null) === id,
        ),
      );
    });

    /** Just pressing Enter (empty string) also gives None. */
    it("test_cli_empty_enter_also_gives_none", () => {
      expect(pyStrip("") || null).toBeNull();
    });
  });

  describe("TestFullJourney", () => {
    /** validate_user_id is the guard every runner.run() call passes through. */
    it("test_runner_boundary_catches_what_the_cli_misses", () => {
      fc.assert(
        fc.property(WHITESPACE, CLEAN_ID, (ws, id) => {
          expect(validateUserId(ws), "whitespace → None at the boundary").toBeNull();
          expect(validateUserId(id), "clean id survives validation").toBe(id);
        }),
      );
    });

    /** Auth0-style 'sub' claims ('auth0|64abc...') pass unchanged; the colon delimiter still rejects. */
    it("test_pipe_allowed_for_auth0_sub_claims", () => {
      fc.assert(
        fc.property(fc.stringMatching(/^[0-9a-f]{8,24}$/), CLEAN_ID, (sub, id) => {
          const auth0Id = `auth0|${sub}`;
          expect(validateUserId(auth0Id), "Auth0 sub with '|' must be accepted").toBe(auth0Id);
          expect(validateConversationId(auth0Id)).toBe(auth0Id);
          // The colon delimiter must still be rejected (cross-tenant key safety).
          expect(() => validateUserId(`u:${id}`)).toThrow(InvalidIdentifierError);
        }),
      );
    });
  });
});
