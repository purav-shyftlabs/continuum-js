// TS-only: core/context.py has no direct Python tests; spec 06 WP1 asks for set/restore/clear and scopes.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  _userIdVar,
  type ContextIds,
  ContextManager,
  ExecutionContext,
  getAgentName,
  getContextManager,
  getCurrentContext,
  getRunId,
  getSessionId,
  getSpanId,
  getTraceId,
  getUserId,
  pyIsoformat,
} from "../../src/index.js";

const KEYS = ["traceId", "spanId", "userId", "sessionId", "runId", "agentName"] as const;
const id = fc.option(fc.string({ minLength: 1 }), { nil: null });
const ids = fc.record(
  Object.fromEntries(KEYS.map((k) => [k, id])) as Record<(typeof KEYS)[number], typeof id>,
);
const getters = {
  traceId: getTraceId,
  spanId: getSpanId,
  userId: getUserId,
  sessionId: getSessionId,
  runId: getRunId,
  agentName: getAgentName,
};
const current = (): Record<string, string | null> =>
  Object.fromEntries(KEYS.map((k) => [k, getters[k]()]));
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Run in a fresh child context so sets do not leak between properties. */
const isolated = <R>(fn: () => R): R =>
  _userIdVar.run(null, () => {
    getContextManager().clearContext();
    return fn();
  });

describe("ContextManager", () => {
  it("setContext sets only non-null values; the token holds the prior values; restore sets them back", () => {
    fc.assert(
      fc.property(ids, ids, (a, b) =>
        isolated(() => {
          const m = new ContextManager();
          m.setContext(a);
          const before = current();
          const token = m.setContext(b);
          expect(token).toEqual(before);
          for (const k of KEYS) expect(getters[k]()).toBe(b[k] ?? before[k]);
          m.restoreContext(token);
          expect(current()).toEqual(before);
        }),
      ),
    );
  });

  it("clearContext sets every value to null", () => {
    fc.assert(
      fc.property(ids, (a) =>
        isolated(() => {
          const m = getContextManager();
          m.setContext(a);
          m.clearContext();
          expect(Object.values(current()).every((v) => v === null)).toBe(true);
        }),
      ),
    );
  });

  it("getCurrent returns a new context with empty metadata matching the getters", () => {
    fc.assert(
      fc.property(ids, (a) =>
        isolated(() => {
          getContextManager().setContext(a);
          const c1 = getCurrentContext();
          const c2 = getCurrentContext();
          expect(c1).not.toBe(c2);
          expect(c1.metadata).toEqual({});
          for (const k of KEYS) expect(c1[k]).toBe(a[k]);
        }),
      ),
    );
  });

  it("an imperative set persists across later awaits in the same flow", async () => {
    await fc.assert(
      fc.asyncProperty(ids, async (a) => {
        await isolated(async () => {
          getContextManager().setContext(a);
          await tick();
          for (const k of KEYS) expect(getters[k]()).toBe(a[k]);
        });
      }),
      { numRuns: 20 },
    );
  });

  it("_userIdVar is the user_id var behind getUserId", () => {
    fc.assert(
      fc.property(id, (u) => {
        expect(_userIdVar.name).toBe("user_id");
        expect(_userIdVar.run(u, getUserId)).toBe(u);
      }),
    );
  });
});

describe("ContextScope", () => {
  it("run: enter sets values (inheriting the rest), exit restores, even on throw", () => {
    fc.assert(
      fc.property(ids, ids, fc.boolean(), (outer, inner, fail) =>
        isolated(() => {
          const m = getContextManager();
          m.setContext(outer);
          const before = current();
          const body = (ctx: ExecutionContext): void => {
            for (const k of KEYS) expect(ctx[k]).toBe(inner[k] ?? before[k]);
            if (fail) throw new Error("boom");
          };
          if (fail) expect(() => m.context(inner).run(body)).toThrow("boom");
          else m.context(inner).run(body);
          expect(current()).toEqual(before);
        }),
      ),
    );
  });

  it("runAsync restores after the body settles and never leaks into the caller", async () => {
    await fc.assert(
      fc.asyncProperty(ids, ids, async (outer, inner: ContextIds) => {
        await isolated(async () => {
          const m = getContextManager();
          m.setContext(outer);
          const before = current();
          const seen = await m.context(inner).runAsync(async () => {
            await tick();
            return current();
          });
          for (const k of KEYS) expect(seen[k]).toBe(inner[k] ?? before[k]);
          expect(current()).toEqual(before);
        });
      }),
      { numRuns: 20 },
    );
  });

  it("spanContext / agentContext change one value and keep the rest; enter/exit pair restores", () => {
    fc.assert(
      fc.property(
        ids,
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        (outer, span, agent) =>
          isolated(() => {
            const m = getContextManager();
            m.setContext(outer);
            const before = current();
            const s = m.spanContext(span);
            const ctx = s.enter();
            expect(ctx.spanId).toBe(span);
            const inner = m.agentContext(agent).run((c) => c);
            expect({ ...inner.toDict(), created_at: 0 }).toMatchObject({
              span_id: span,
              agent_name: agent,
              trace_id: before.traceId,
            });
            s.exit();
            expect(current()).toEqual(before);
          }),
      ),
    );
  });
});

describe("ExecutionContext", () => {
  it("toDict uses snake_case keys and Python isoformat; withSpan/withAgent copy and keep created_at", () => {
    fc.assert(
      fc.property(
        ids,
        fc.dictionary(fc.string(), fc.integer()),
        fc.date({ noInvalidDate: true }),
        fc.string(),
        (a, metadata, createdAt, x) => {
          const c = new ExecutionContext({ ...a, metadata, createdAt });
          expect(c.toDict()).toEqual({
            trace_id: a.traceId,
            span_id: a.spanId,
            user_id: a.userId,
            session_id: a.sessionId,
            run_id: a.runId,
            agent_name: a.agentName,
            metadata,
            created_at: pyIsoformat(createdAt.getTime() * 1000),
          });
          const s = c.withSpan(x);
          const g = c.withAgent(x);
          expect(s.spanId).toBe(x);
          expect(g.agentName).toBe(x);
          for (const d of [s, g]) {
            expect(d.createdAt).toBe(createdAt);
            expect(d.metadata).toEqual(metadata);
            expect(d.metadata).not.toBe(metadata);
          }
        },
      ),
    );
  });
});
