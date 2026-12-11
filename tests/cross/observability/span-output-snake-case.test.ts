// TS-only: object outputs of traced methods (execute_handoff, session_*_get_metadata,
// memory_search) reach the span with Python's snake_case keys: `_serializeOutput` prefers the
// model's `toDict()` over its camelCase fields, and MemorySearchResult has a `toDict()` shaped like
// Python's `model_dump()`.
import { HandoffResult } from "@shyftlabs/continuum-agent";
import { PyDateTime } from "@shyftlabs/continuum-core";
import { MemoryEntry, MemorySearchResult } from "@shyftlabs/continuum-memory";
import { truncateData } from "@shyftlabs/continuum-observability";
import { SessionMetadata } from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
// Not in the barrel; the same module the barrel's observe() uses.
import { _serializeOutput } from "../../../packages/observability/src/decorators.js";

const id = fc.stringMatching(/^[a-z0-9-]{1,16}$/);
const opt = fc.option(id, { nil: null });
const spanOutput = (o: unknown) => truncateData(_serializeOutput(o)) as Record<string, unknown>;
const noCamel = (o: Record<string, unknown>) => {
  for (const k of Object.keys(o)) expect(k).toMatch(/^[a-z0-9_]+$/);
};

describe("span outputs use Python's snake_case keys", () => {
  it("HandoffResult", () => {
    fc.assert(
      fc.property(id, id, id, fc.boolean(), opt, (hid, from, to, ok, err) => {
        const out = spanOutput(
          new HandoffResult({
            handoffId: hid,
            fromAgent: from,
            toAgent: to,
            success: ok,
            error: err,
          }),
        );
        expect(Object.keys(out)).toEqual([
          ...["handoff_id", "from_agent", "to_agent", "success", "response", "error"],
          "returned_to_parent",
        ]);
        expect(out).toMatchObject({ handoff_id: hid, from_agent: from, to_agent: to });
      }),
    );
  });

  it("SessionMetadata", () => {
    fc.assert(
      fc.property(id, opt, opt, fc.nat(1000), (sid, uid, aid, n) => {
        const now = PyDateTime.now();
        const out = spanOutput(
          new SessionMetadata({
            sessionId: sid,
            userId: uid,
            agentId: aid,
            createdAt: now,
            lastAccessedAt: now,
            messageCount: n,
          }),
        );
        noCamel(out);
        expect(out).toMatchObject({ session_id: sid, user_id: uid, message_count: n });
      }),
    );
  });

  it("MemorySearchResult: model_dump keys, every entry field present", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id,
            memory: fc.string(),
            score: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true }), { nil: null }),
          }),
          { maxLength: 4 },
        ),
        fc.string(),
        fc.nat(20),
        (rows, query, limit) => {
          const results = rows.map((r) => new MemoryEntry(r));
          const out = spanOutput(
            new MemorySearchResult({ results, query, limit, totalResults: results.length }),
          );
          expect(Object.keys(out)).toEqual(["results", "query", "limit", "total_results"]);
          expect(out.total_results).toBe(rows.length);
          for (const [i, e] of (out.results as Record<string, unknown>[]).entries()) {
            expect(Object.keys(e)).toEqual([
              ...["id", "memory", "hash", "user_id", "agent_id", "conversation_id", "metadata"],
              ...["created_at", "updated_at", "score"],
            ]);
            expect(e.id).toBe(rows[i]?.id);
          }
        },
      ),
    );
  });
});
