// Ported from tests/unit/test_memory_adversarial.py @ continuum 2.1.0 (fa2f7de)
// Scope and type sections (05-WP2). Client, provider and config sections land with 05-WP3 / 05-WP4.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isScopeRegistered, MemoryEntry, MemoryScope } from "../../src/index.js";

describe("TestConversationIdMapping", () => {
  it("test_mem0_result_run_id_mapped_back_to_conversation_id", () => {
    fc.assert(
      fc.property(fc.string(), fc.string({ minLength: 1 }), (i, runId) => {
        const entry = MemoryEntry.fromMem0Result({ id: i, memory: "test", run_id: runId });
        expect(entry.conversationId).toBe(runId);
        expect(entry.toDict().conversation_id).toBe(runId);
      }),
    );
  });
});

describe("TestIdentifierMisuse", () => {
  it("test_whitespace_only_user_id_is_accepted_silently", () => {
    // GAP: a non-empty string passes the truthiness check; nothing strips or rejects whitespace.
    fc.assert(
      fc.property(fc.stringMatching(/^[ \t\n\r\f\v]+$/), (u) => {
        const scope = MemoryScope.user(u);
        expect(scope.userId).toBe(u);
        expect(scope.toIdentifiers().user_id).toBe(u);
      }),
    );
  });

  it("test_zero_width_space_user_id_is_accepted_silently", () => {
    const invisible = fc.constantFrom("​", "‌", "‍", "⁠", "﻿");
    fc.assert(
      fc.property(fc.array(invisible, { minLength: 1, maxLength: 4 }), (chars) => {
        const u = chars.join("");
        expect(MemoryScope.user(u).userId).toBe(u);
      }),
    );
  });

  it("test_integer_user_id_bypasses_type_check", () => {
    // GAP: types are not enforced at runtime; a truthy number reaches the provider unchanged.
    fc.assert(
      fc.property(
        fc.integer().filter((n) => n !== 0),
        (n) => {
          const scope = MemoryScope.user(n as unknown as string);
          expect(scope.userId).toBe(n);
          expect(scope.toIdentifiers().user_id).toBe(n);
        },
      ),
    );
  });

  it("test_list_as_user_id_bypasses_type_check", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { minLength: 1, maxLength: 3 }), (list) => {
        expect(MemoryScope.user(list as unknown as string).userId).toEqual(list);
      }),
    );
  });

  it("test_unregistered_isolation_mode_raises_on_scope_build", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), (mode, u) => {
        fc.pre(!isScopeRegistered(mode));
        expect(() => MemoryScope.fromIsolationMode(mode, { userId: u })).toThrow(
          `Unknown scope type: ${mode}.`,
        );
      }),
    );
  });
});
