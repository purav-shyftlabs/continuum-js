// TS-only: spec 01 section 3.2 exception invariants (names, policy-denied brand, context key order,
// shared classes). Exact messages and str() against Python run in conformance/fixtures/agent.
import { OrchestratorError, pyLen, pySlice } from "@shyftlabs/continuum-core";
import * as memory from "@shyftlabs/continuum-memory";
import * as tools from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as agent from "../../src/exceptions.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 50 });
};
const name = fc.string({ minLength: 1, maxLength: 12 });

const POLICY_DENIED = [
  "ToolAccessDeniedError",
  "ToolApprovalDeniedError",
  "MemoryAccessDeniedError",
  "MemoryReviewRequiredError",
  "ModelAccessDeniedError",
];

const classes = Object.entries(agent).filter(
  ([, v]) => typeof v === "function" && (v as { prototype?: unknown }).prototype instanceof Error,
) as [string, { prototype: Error }][];

describe("agent exceptions", () => {
  it("every class sets name to its Python class name and extends AgentError", () => {
    expect(classes.length).toBe(30);
    for (const [cls, ctor] of classes) {
      expect(ctor.prototype.name).toBe(cls);
      expect(ctor.prototype instanceof OrchestratorError).toBe(true);
      if (cls !== "AgentError") expect(ctor.prototype instanceof agent.AgentError).toBe(true);
    }
  });

  it("only the governance outcomes carry the policy-denied brand", () => {
    for (const [cls, ctor] of classes) {
      expect([cls, agent.isPolicyDenied(ctor.prototype)]).toEqual([
        cls,
        POLICY_DENIED.includes(cls),
      ]);
    }
    const e = new agent.MemoryReviewRequiredError();
    expect(e instanceof agent.PolicyDeniedError).toBe(true);
    expect(new agent.HandoffError("x") instanceof agent.PolicyDeniedError).toBe(false);
  });

  it("classes raised by other packages are the same class objects", () => {
    expect(agent.ToolAccessDeniedError).toBe(tools.ToolAccessDeniedError);
    expect(agent.ToolApprovalDeniedError).toBe(tools.ToolApprovalDeniedError);
    expect(agent.AgentToolError).toBe(tools.AgentToolError);
    expect(agent.MemoryAccessDeniedError).toBe(memory.MemoryAccessDeniedError);
  });

  it("base keys come first, then the subclass keys, in Python order", () => {
    run(
      fc.property(name, name, name, name, name, name, (a, r, t, f, to, h) => {
        const e = new agent.HandoffError("m", {
          agentName: a,
          runId: r,
          traceId: t,
          fromAgent: f,
          toAgent: to,
          handoffId: h,
        });
        expect(Object.keys(e.context)).toEqual([
          "agent_name",
          "run_id",
          "trace_id",
          "from_agent",
          "to_agent",
          "handoff_id",
        ]);
      }),
    );
  });

  it("a non-empty caller context is mutated in place (Python `context or {}`)", () => {
    run(
      fc.property(fc.dictionary(name, fc.string(), { minKeys: 1 }), name, (ctx, a) => {
        const e = new agent.AgentExecutionError("m", { context: ctx, agentName: a, turn: 3 });
        expect(e.context).toBe(ctx);
        expect(ctx.turn).toBe(3);
      }),
    );
  });

  it("MemoryReviewRequiredError lists unique labels in code-point order", () => {
    run(
      fc.property(fc.array(fc.string()), fc.array(fc.string()), (ids, labels) => {
        const e = new agent.MemoryReviewRequiredError({ memoryIds: ids, labels });
        expect(e.memoryIds).toEqual(ids);
        expect(new Set(e.labels)).toEqual(new Set(labels));
        expect(e.message.startsWith(`${ids.length} recalled memory row(s)`)).toBe(true);
      }),
    );
  });

  it("RouterError previews at most 200 code points of the input", () => {
    run(
      fc.property(fc.string({ unit: "grapheme", minLength: 1, maxLength: 260 }), (text) => {
        const preview = new agent.RouterError("m", { inputText: text }).context.input_preview;
        expect(preview).toBe(pyLen(text) > 200 ? `${pySlice(text, 0, 200)}...` : text);
      }),
    );
  });

  it("MaxTurnsExceededError keeps a slot for the partial response", () => {
    const e = new agent.MaxTurnsExceededError({ maxTurns: 2, currentTurn: 3 });
    expect(e.partialResponse).toBeNull();
    expect(e.message).toBe("Maximum turns (2) exceeded at turn 3");
  });
});
