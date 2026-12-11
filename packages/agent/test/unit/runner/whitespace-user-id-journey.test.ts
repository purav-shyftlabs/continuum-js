// Ported from tests/unit/test_whitespace_user_id_journey.py @ continuum 2.1.0 (fa2f7de)
// Checkpoints 2-4 of the whitespace user_id journey and the framework-boundary summary: the session
// key computation strips whitespace ids to an anonymous UUID and rejects malformed ones, while the
// layers below the boundary (RunContext, MemoryScope) stay unguarded pass-throughs. Checkpoint 1 and
// the CLI/boundary cases are ported in packages/core/test/unit/whitespace-user-id-journey.test.ts.
import { InvalidIdentifierError, pyStrip } from "@shyftlabs/continuum-core";
import { MemoryScope } from "@shyftlabs/continuum-memory";
import { SessionConfig } from "@shyftlabs/continuum-session";
import { RedisSessionProvider } from "@shyftlabs/continuum-session-redis";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createRunContext, RunContext } from "../../../src/index.js";
import { runs } from "./runner-fakes.js";

const WHITESPACE = fc
  .array(fc.constantFrom(" ", "\t", "\n", "\r", "\v", "\f"), { minLength: 1, maxLength: 6 })
  .map((a) => a.join("")); // what a user might accidentally type
const CLEAN_ID = fc.stringMatching(/^[a-z][a-z0-9]{0,15}$/);

const anonymous = (key: string): boolean => !key.startsWith("u:") && !key.startsWith("c:");

describe("test_whitespace_user_id_journey", () => {
  describe("TestCheckpoint2_SessionIdComputation", () => {
    // The plaintext key shape is asserted, so hashing is pinned off.
    const provider = () =>
      new RedisSessionProvider(new SessionConfig({ hash_session_ids: false }), {
        autoInitialize: false,
      });

    it("test_whitespace_user_id_falls_through_to_uuid", () => {
      fc.assert(
        fc.property(WHITESPACE, (ws) => {
          expect(anonymous(provider()._computeSessionId(null, ws, null))).toBe(true);
        }),
        runs,
      );
    });

    it("test_colon_user_id_is_rejected", () => {
      fc.assert(
        fc.property(CLEAN_ID, (victim) => {
          expect(() => provider()._computeSessionId(null, `u:${victim}`, null)).toThrow(
            InvalidIdentifierError,
          );
        }),
        runs,
      );
    });

    it("test_none_user_id_falls_through_to_uuid", () => {
      expect(anonymous(provider()._computeSessionId(null, null, null))).toBe(true);
    });

    it("test_clean_user_id_produces_expected_key", () => {
      fc.assert(
        fc.property(CLEAN_ID, (id) => {
          expect(provider()._computeSessionId(null, id, null)).toBe(`u:${id}`);
        }),
        runs,
      );
    });

    it("test_explicit_session_id_is_trusted_as_is", () => {
      // An explicit session_id (internal handoff calls) bypasses validation.
      expect(provider()._computeSessionId("internal:handoff:id", null, null)).toBe(
        "internal:handoff:id",
      );
    });
  });

  describe("TestCheckpoint3_RunContext", () => {
    it("test_run_context_accepts_whitespace_user_id", () => {
      fc.assert(
        fc.property(WHITESPACE, (ws) => {
          // FINDING: a plain data class with no validation stores it verbatim.
          expect(createRunContext({ userId: ws }).userId).toBe(ws);
        }),
        runs,
      );
    });

    it("test_run_context_type_is_dataclass_not_pydantic", () => {
      // A plain class: construction runs no field validation (no zod schema behind it).
      const ctx = new RunContext({ runId: "r", userId: "   " });
      expect(ctx).toBeInstanceOf(RunContext);
      expect(ctx.userId).toBe("   ");
      expect("schema" in RunContext).toBe(false);
    });

    it("test_run_context_none_user_id_is_also_accepted", () => {
      expect(createRunContext({ userId: null }).userId).toBeNull();
    });

    it("test_run_context_clean_user_id_stored_as_is", () => {
      fc.assert(
        fc.property(CLEAN_ID, (id) => {
          expect(createRunContext({ userId: id }).userId).toBe(id);
        }),
        runs,
      );
    });
  });

  describe("TestCheckpoint4_MemoryScope", () => {
    it("test_memory_scope_accepts_whitespace_user_id", () => {
      fc.assert(
        fc.property(WHITESPACE, (ws) => {
          expect(MemoryScope.user(ws).userId).toBe(ws);
        }),
        runs,
      );
    });

    it("test_memory_scope_whitespace_reaches_to_identifiers", () => {
      fc.assert(
        fc.property(WHITESPACE, (ws) => {
          expect(MemoryScope.user(ws).toIdentifiers()).toEqual({ user_id: ws });
        }),
        runs,
      );
    });

    it("test_memory_scope_rejects_empty_string", () => {
      expect(() => MemoryScope.user("")).toThrow(/user_id is required/);
    });

    it("test_from_isolation_mode_also_accepts_whitespace", () => {
      fc.assert(
        fc.property(WHITESPACE, (ws) => {
          expect(MemoryScope.fromIsolationMode("user", { userId: ws }).userId).toBe(ws);
        }),
        runs,
      );
    });

    it("test_clean_user_id_accepted_normally", () => {
      fc.assert(
        fc.property(CLEAN_ID, (id) => {
          const scope = MemoryScope.user(id);
          expect(scope.userId).toBe(id);
          expect(scope.toIdentifiers()).toEqual({ user_id: id });
        }),
        runs,
      );
    });
  });

  describe("TestFullJourney", () => {
    it("test_guards_now_live_at_the_framework_boundaries", () => {
      fc.assert(
        fc.property(WHITESPACE, (ws) => {
          // Layer 1: CLI input handling.
          expect(pyStrip(ws) || null).toBeNull();
          // Layer 2: session id, now guarded (whitespace becomes an anonymous UUID key).
          const provider = new RedisSessionProvider(new SessionConfig(), { autoInitialize: false });
          expect(anonymous(provider._computeSessionId(null, ws, null))).toBe(true);
          // Layer 3: RunContext stores it verbatim (the runner validates before building it).
          expect(createRunContext({ userId: ws }).userId).toBe(ws);
          // Layer 4: MemoryScope stays a documented pass-through.
          expect(MemoryScope.user(ws).userId).toBe(ws);
        }),
        runs,
      );
    });
  });
});
