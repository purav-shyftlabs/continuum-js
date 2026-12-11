// TS-only: agent utils (spec 01 sections 3.16, 3.17, 4.9): circuit breaker on an injected clock,
// messageToDict, publishActivePolicy, injectToolContextToPrompt, tool-call accessors.
import { getActivePolicy, PolicyStore, pyFixed } from "@shyftlabs/continuum-core";
import { ToolContextState } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CircuitBreaker,
  CircuitBreakerOpen,
  createRunContext,
  injectToolContextToPrompt,
  messageToDict,
  PUBLISHES_ACTIVE_POLICY,
  publishActivePolicy,
  type RunContext,
  tcArgs,
  tcId,
  tcName,
  tcToDict,
} from "../../src/index.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 50 });
};

describe("CircuitBreaker", () => {
  it("rejects with the remaining cooldown until it elapses, then lets a probe through", () => {
    run(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 1, max: 300 }),
        fc.double({ min: 0, max: 0.99, noNaN: true }),
        (threshold, cooldown, frac) => {
          const clock = { t: 50 };
          const cb = new CircuitBreaker({ threshold, cooldown, now: () => clock.t });
          for (let i = 0; i < threshold - 1; i++) cb.recordFailure();
          expect(cb.state).toBe("closed");
          cb.recordFailure();
          expect(cb.failureCount).toBe(threshold);
          clock.t += cooldown * frac;
          const remaining = cooldown - (clock.t - 50);
          expect(() => cb.check()).toThrow(
            `Circuit breaker is open. Retry after ${pyFixed(remaining, 1)}s`,
          );
          clock.t = 50 + cooldown;
          expect(cb.state).toBe("half_open");
          cb.recordSuccess();
          expect([cb.state, cb.failureCount]).toEqual(["closed", 0]);
        },
      ),
    );
  });

  it("a failed probe re-opens it; reset closes it", () => {
    const clock = { t: 0 };
    const cb = new CircuitBreaker({ threshold: 1, cooldown: 10, now: () => clock.t });
    cb.recordFailure();
    clock.t = 10;
    cb.check();
    cb.recordFailure();
    expect(() => cb.check()).toThrow(CircuitBreakerOpen);
    cb.reset();
    expect(() => cb.check()).not.toThrow();
  });
});

describe("messageToDict", () => {
  it("returns a plain dict itself and converts everything else", () => {
    run(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (m) => {
        expect(messageToDict(m)).toBe(m);
      }),
    );
    // A plain object is a Python dict even with a toDict key; class instances are converted.
    class Msg {
      toDict = () => ({ role: "a" });
    }
    class Model {
      modelDump = () => ({ role: "b" });
    }
    expect(messageToDict(new Msg())).toEqual({ role: "a" });
    expect(messageToDict(new Model())).toEqual({ role: "b" });
    expect(messageToDict(null)).toEqual({ role: "user", content: "None" });
    expect(messageToDict(["x"])).toEqual({ role: "user", content: "['x']" });
  });
});

describe("publishActivePolicy", () => {
  class FakeWorkflow {
    name = "wf-agent";
    policyStore: PolicyStore | null = new PolicyStore();
    seen: unknown = undefined;
  }
  const execute = publishActivePolicy(async function (
    this: FakeWorkflow,
    _input: string,
    arg?: RunContext | { context?: RunContext },
  ) {
    void arg;
    await Promise.resolve();
    this.seen = getActivePolicy();
    return "ok";
  });

  it("publishes the policy for a positional or option-object context and restores it", async () => {
    for (const labels of [["pii"], ["phi", "x"]]) {
      const ctx = createRunContext({ dataLabels: labels });
      for (const arg of [ctx, { context: ctx }]) {
        const wf = new FakeWorkflow();
        expect(await execute.call(wf, "in", arg)).toBe("ok");
        const ap = wf.seen as { subject: string; dataLabels: Set<string> };
        expect(ap.subject).toBe("wf-agent");
        expect(ap.dataLabels).toEqual(new Set(labels));
        expect(getActivePolicy()).toBeNull();
      }
    }
  });

  it("runs unchanged without a context and carries the marker", async () => {
    const wf = new FakeWorkflow();
    wf.policyStore = null;
    await execute.call(wf, "in");
    expect(wf.seen).toBeNull();
    expect(execute[PUBLISHES_ACTIVE_POLICY]).toBe(true);
    expect(execute.publishesActivePolicy).toBe(true);
  });
});

describe("injectToolContextToPrompt", () => {
  it("is null when empty, adds the session sentence only with a session_id", () => {
    expect(injectToolContextToPrompt(new ToolContextState())).toBeNull();
    run(
      fc.property(fc.string({ minLength: 1, maxLength: 8 }), fc.boolean(), (value, withSession) => {
        const state = new ToolContextState();
        state.set("shop", withSession ? "session_id" : "cart_id", value);
        const text = injectToolContextToPrompt(state) as string;
        expect(text.startsWith(state.toPromptContext() as string)).toBe(true);
        expect(text.includes("IMPORTANT: A session already exists.")).toBe(withSession);
      }),
    );
  });
});

describe("tool-call accessors", () => {
  it("read models and dicts alike, with Python's fallbacks", () => {
    run(
      fc.property(fc.string(), fc.string(), fc.string(), (id, name, args) => {
        const tc = { id, type: "function", function: { name, arguments: args } };
        expect([tcId(tc), tcName(tc), tcArgs(tc)]).toEqual([id, name, args]);
        expect(tcToDict(tc)).toBe(tc);
      }),
    );
    expect([tcId({}), tcName({}), tcArgs({})]).toEqual(["", "", "{}"]);
    expect(tcToDict({ toDict: () => ({ id: "x" }) })).toEqual({ id: "x" });
  });
});
