// TS-only: the traceAgent sync/async matrix (spec 06 §3.6, §5.3), including the preserved quirks:
// the sync new-trace path sets the *existing* trace client and never restores, and the async path
// creates a trace whenever there is no context. Names, ids and errors are generated.
import { ModelAccessDeniedError, pyStr } from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { traceAgent } from "../../src/decorators-agent.js";
import * as er from "../../src/error-reporter.js";
import * as pm from "../../src/provider-manager.js";
import * as tc from "../../src/trace-context.js";
import { type FakeClient, underTrace, word } from "./decorators-fakes.js";

const runs = { numRuns: 15 };

/** A fake provider manager whose trace() returns a recording trace with a generated id. */
function fakeManager(traceId: string) {
  const trace = { id: traceId, update: vi.fn() };
  const manager = { isEnabled: true, trace: vi.fn(() => trace), flush: vi.fn(async () => {}) };
  vi.spyOn(pm, "getProviderManager").mockReturnValue(manager as unknown as pm.ProviderManager);
  const rep = vi.spyOn(er, "reportError").mockImplementation(() => {});
  rep.mockClear(); // one spy for the whole property run
  return { trace, manager, rep };
}

const fresh = <R>(fn: () => R): R =>
  tc.forkTraceContext(() => {
    tc.clearTraceContext();
    return fn();
  });

describe("traceAgent sync", () => {
  it("existing trace: a span agent.<name> with agent_type metadata, no new trace", () => {
    fc.assert(
      fc.property(word, word, word, (name, agentType, v) => {
        const { manager } = fakeManager(v);
        underTrace((root) => {
          const out = traceAgent({ name, agentType })((x: string) => x)(v);
          expect(out).toBe(v);
          expect(root.children[0]?.body).toMatchObject({
            name: `agent.${name}`,
            metadata: { agent_type: agentType },
            input: { args: [v] },
          });
          expect(root.children[0]?.ends[0]?.output).toBe(v);
        });
        expect(manager.trace).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("existing trace: an error is reported with the existing trace id", () => {
    fc.assert(
      fc.property(word, word, (name, msg) => {
        const { rep } = fakeManager(msg);
        underTrace((_root, traceId) => {
          const error = new RangeError(msg);
          const fn = traceAgent({ name })(() => {
            throw error;
          });
          expect(fn).toThrow(error);
          expect(rep).toHaveBeenCalledWith(error, { context: `agent.${name}`, trace_id: traceId });
        });
      }),
      runs,
    );
  });

  it("no trace context and no createNewTrace: warns and runs untraced", () => {
    const logs = captureLogs({ logger: "continuum.observability.decorators" });
    fc.assert(
      fc.property(word, word, (name, v) => {
        logs.records.length = 0;
        const { manager } = fakeManager(v);
        fresh(() => expect(traceAgent({ name })(() => v)()).toBe(v));
        expect(manager.trace).not.toHaveBeenCalled();
        expect(logs.text()).toContain(
          `@trace_agent on '${name}' called without trace context. Skipping trace creation (use create_new_trace=True to create trace). Function will execute without tracing.`,
        );
      }),
      runs,
    );
  });

  it("createNewTrace without context: new trace, existing (null) client set, never restored", () => {
    fc.assert(
      fc.property(word, word, word, word, (name, traceId, userId, sessionId) => {
        const { trace, manager } = fakeManager(traceId);
        fresh(() => {
          const fn = traceAgent({ name, createNewTrace: true })((_req: object) => "ok");
          expect(fn({ user_id: userId, sessionId })).toBe("ok");
          expect(manager.trace).toHaveBeenCalledWith(name, {
            user_id: userId,
            session_id: sessionId,
            input: { args: [{ user_id: userId, sessionId }] },
            metadata: { agent_type: "agent" },
          });
          // parity: the context keeps the new trace id but the *old* client (null here).
          expect(tc.getCurrentTraceId()).toBe(traceId);
          expect(tc.getCurrentTraceClient()).toBeNull();
          expect(tc.getCurrentUserId()).toBe(userId);
          expect(trace.update).toHaveBeenCalledWith({ output: "ok" });
          expect(manager.flush).toHaveBeenCalledTimes(1);
        });
      }),
      runs,
    );
  });

  it("createNewTrace errors: denial -> policy_denied key and no report; else error key + report", () => {
    fc.assert(
      fc.property(word, word, word, fc.boolean(), (name, traceId, msg, denied) => {
        const { trace, rep } = fakeManager(traceId);
        fresh(() => {
          const error = denied
            ? new ModelAccessDeniedError({ model: msg, policyName: name })
            : new TypeError(msg);
          const fn = traceAgent({ name, createNewTrace: true })(() => {
            throw error;
          });
          expect(fn).toThrow(error);
          const key = denied ? "policy_denied" : "error";
          expect(trace.update).toHaveBeenCalledWith({
            metadata: { agent_type: "agent", [key]: pyStr(error), error_type: error.name },
          });
          if (denied) expect(rep).not.toHaveBeenCalled();
          else
            expect(rep).toHaveBeenCalledWith(error, {
              context: `agent.${name}`,
              trace_id: traceId,
              user_id: null,
            });
        });
      }),
      runs,
    );
  });
});

describe("traceAgent async", () => {
  it("existing trace and no createNewTrace: a span, no new trace", async () => {
    await fc.assert(
      fc.asyncProperty(word, word, async (name, v) => {
        const { manager } = fakeManager(v);
        await underTrace(async (root: FakeClient) => {
          await expect(traceAgent({ name })(async () => v)()).resolves.toBe(v);
          expect(root.children[0]?.body).toMatchObject({ name: `agent.${name}` });
          expect(root.children[0]?.ends[0]?.output).toBe(v);
        });
        expect(manager.trace).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("no context, or createNewTrace: a new trace, no context set, error key always", async () => {
    await fc.assert(
      fc.asyncProperty(word, word, word, fc.boolean(), async (name, traceId, msg, withContext) => {
        const { trace, manager, rep } = fakeManager(traceId);
        const body = async () => {
          const before = tc.getCurrentTraceId();
          const error = new ModelAccessDeniedError({ model: msg, policyName: name });
          const opts = { name, createNewTrace: withContext };
          await expect(traceAgent(opts)(async () => msg)()).resolves.toBe(msg);
          await expect(
            traceAgent(opts)(async () => {
              throw error;
            })(),
          ).rejects.toBe(error);
          expect(tc.getCurrentTraceId()).toBe(before);
          expect(manager.trace).toHaveBeenCalledTimes(2);
          expect(trace.update).toHaveBeenCalledWith({ output: msg });
          // parity: no policy_denied key on the async path; reportError's chokepoint drops it.
          expect(trace.update).toHaveBeenCalledWith({
            metadata: { agent_type: "agent", error: pyStr(error), error_type: error.name },
          });
          expect(rep).toHaveBeenCalledWith(error, {
            context: `agent.${name}`,
            trace_id: traceId,
            user_id: null,
          });
          expect(manager.flush).toHaveBeenCalledTimes(2);
        };
        await (withContext ? underTrace(body) : fresh(body));
      }),
      runs,
    );
  });
});
