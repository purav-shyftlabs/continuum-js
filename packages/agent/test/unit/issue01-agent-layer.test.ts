// Ported from tests/unit/test_issue01_agent_layer.py @ continuum 2.1.0 (fa2f7de)
//
// The 01-WP1 classes: circuit breaker, RunState stack, TokenUsage.add, AgentResponse.errorResponse.
// TestBaseAgentClone ported with 01-WP2, TestValidationUtils with 01-WP3. Python sleeps past the cooldown;
// here the breaker gets an injected clock. "Concurrent" tests interleave async callers (JS has no
// threads; the invariant is the same: no lost updates, no corrupt state).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentResponse,
  BaseAgent,
  CircuitBreaker,
  CircuitBreakerOpen,
  ResponseStatus,
  RunContext,
  RunState,
  TokenUsage,
  validateInput,
} from "../../src/index.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 50 });
};

/** A breaker on a manual clock (seconds). */
function breaker(threshold: number, cooldown: number) {
  const clock = { t: 1000 };
  return { cb: new CircuitBreaker({ threshold, cooldown, now: () => clock.t }), clock };
}

describe("TestCircuitBreaker", () => {
  it("test_closed_state_allows_calls", () => {
    run(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 120 }), (n, c) => {
        expect(() => breaker(n, c).cb.check()).not.toThrow();
      }),
    );
  });

  it("test_opens_after_threshold_failures", () => {
    run(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 120 }), (n, c) => {
        const { cb } = breaker(n, c);
        for (let i = 0; i < n; i++) cb.recordFailure();
        expect(() => cb.check()).toThrow(CircuitBreakerOpen);
      }),
    );
  });

  it("test_half_open_after_cooldown", () => {
    run(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 120 }), (n, c) => {
        const { cb, clock } = breaker(n, c);
        for (let i = 0; i < n; i++) cb.recordFailure();
        clock.t += c + 0.1;
        expect(() => cb.check()).not.toThrow();
        expect(cb.state).toBe("half_open");
      }),
    );
  });

  it("test_concurrent_check_is_safe", async () => {
    const { cb, clock } = breaker(1, 1);
    cb.recordFailure();
    clock.t += 1.1;
    const results = await Promise.all(
      Array.from({ length: 20 }, async () => {
        await Promise.resolve();
        try {
          cb.check();
          return "ok";
        } catch (e) {
          return String(e);
        }
      }),
    );
    expect(results).toHaveLength(20);
  });
});

describe("TestRunStateThreadSafety", () => {
  it("test_push_pop_agent_stack", () => {
    run(
      fc.property(fc.array(fc.string(), { minLength: 1, maxLength: 10 }), (names) => {
        const state = new RunState({ runId: "test-run" });
        for (const n of names) state.pushAgent(n);
        expect(state.getAgentStackSnapshot()).toEqual(names);
        expect(state.popAgent()).toBe(names.at(-1));
        expect(state.getAgentStackSnapshot()).toEqual(names.slice(0, -1));
      }),
    );
  });

  it("test_pop_empty_returns_none", () => {
    expect(new RunState({ runId: "test-run" }).popAgent()).toBeNull();
  });

  it("test_concurrent_push", async () => {
    const state = new RunState({ runId: "test-run" });
    await Promise.all(
      Array.from({ length: 5 }, async (_, t) => {
        for (let i = 0; i < 50; i++) {
          await Promise.resolve();
          state.pushAgent(`t${t}-${i}`);
        }
      }),
    );
    expect(state.getAgentStackSnapshot()).toHaveLength(250);
  });
});

const count = fc.nat({ max: 1_000_000 });

describe("TestTokenUsage", () => {
  it("test_add_with_none_values", () => {
    run(
      fc.property(count, count, count, (p, c, t) => {
        const a = new TokenUsage({ promptTokens: p, completionTokens: c, totalTokens: t });
        const b = new TokenUsage({ promptTokens: null, completionTokens: null, totalTokens: null });
        const r = a.add(b);
        expect([r.promptTokens, r.completionTokens, r.totalTokens]).toEqual([p, c, t]);
      }),
    );
  });

  it("test_add_normal", () => {
    run(
      fc.property(count, count, count, count, (p1, t1, p2, t2) => {
        const a = new TokenUsage({ promptTokens: p1, totalTokens: t1 });
        const b = new TokenUsage({ promptTokens: p2, totalTokens: t2 });
        const r = a.add(b);
        expect(r.promptTokens).toBe(p1 + p2);
        expect(r.totalTokens).toBe(t1 + t2);
      }),
    );
  });
});

describe("TestAgentResponseErrorFactory", () => {
  it("test_error_response_creates_valid_response", () => {
    run(
      fc.property(fc.string(), fc.string(), fc.string(), (error, agentName, runId) => {
        const resp = AgentResponse.errorResponse(error, { agentName, runId });
        expect(resp.status).toBe(ResponseStatus.ERROR);
        expect(resp.error).toContain(error);
        expect(resp.agentName).toBe(agentName);
      }),
    );
  });
});

const json = fc.jsonValue();

describe("TestBaseAgentClone", () => {
  it("test_clone_deep_copies_tools", () => {
    run(
      fc.property(fc.array(fc.dictionary(fc.string(), json), { maxLength: 4 }), (tools) => {
        const original = new BaseAgent({
          name: "orig",
          tools: tools.map((t) => ({ ...t, name: "tool1" })),
        });
        const before = JSON.stringify(original.tools);
        const cloned = original.clone({ name: "cloned" });
        expect(cloned.name).toBe("cloned");
        // Mutating the clone's tools must not affect the original.
        cloned.tools.push({ name: "tool2" });
        for (const t of cloned.tools as Record<string, unknown>[]) t.mutated = true;
        expect(original.tools).toHaveLength(tools.length);
        expect(JSON.stringify(original.tools)).toBe(before);
      }),
    );
  });

  it("test_clone_deep_copies_metadata", () => {
    run(
      fc.property(fc.array(fc.integer()), fc.string(), (list, key) => {
        const original = new BaseAgent({ name: "orig", metadata: { [key]: [...list] } });
        const cloned = original.clone();
        (cloned.metadata[key] as number[]).push(4);
        expect(original.metadata[key]).toEqual(list);
      }),
    );
  });
});

describe("TestValidationUtils", () => {
  /** Agent without inputSchema should pass validation. */
  it("test_validate_input_returns_none_for_no_schema", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.string(), fc.array(fc.record({ role: fc.string(), content: fc.string() }))),
        async (input) => {
          expect(
            await validateInput(
              new BaseAgent({ name: "test" }),
              input,
              new RunContext({ runId: "r1" }),
            ),
          ).toBeNull();
        },
      ),
      { numRuns: 50 },
    );
  });
});
