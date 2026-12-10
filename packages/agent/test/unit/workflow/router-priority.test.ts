// Ported from tests/unit/agent/test_router_priority.py @ continuum 2.1.0 (fa2f7de)
// RouterAgent.stampPriority sets RunContext.priority from the matched route's dispatchPriority;
// Route.dispatchPriority defaults to 5. Route names and priorities are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Route, RunContext } from "../../../src/index.js";
import { RouterAgent } from "../../../src/workflow/index.js";
import { agentName, runs } from "./fake-runner.js";

const prio = fc.integer({ min: 1, max: 10 });
const makeContext = () => new RunContext({ runId: "test-run" });
const makeRouter = (routes: Route[]) => new RouterAgent({ name: "triage", routes });

describe("TestStampPriority", () => {
  it("test_stamps_priority_from_matched_route", () => {
    fc.assert(
      fc.property(agentName, prio, (name, p) => {
        const router = makeRouter([
          new Route({ agentName: name, description: "Premium", dispatchPriority: p }),
        ]);
        const ctx = makeContext();
        router.stampPriority(name, ctx);
        expect(ctx.priority).toBe(p);
      }),
      runs,
    );
  });

  it("test_stamps_default_priority_when_not_overridden", () => {
    fc.assert(
      fc.property(agentName, (name) => {
        const router = makeRouter([new Route({ agentName: name, description: "Standard" })]);
        const ctx = makeContext();
        router.stampPriority(name, ctx);
        expect(ctx.priority).toBe(5);
      }),
      runs,
    );
  });

  it("test_no_op_when_context_is_none", () => {
    fc.assert(
      fc.property(agentName, prio, (name, p) => {
        const router = makeRouter([
          new Route({ agentName: name, description: "d", dispatchPriority: p }),
        ]);
        expect(() => router.stampPriority(name, null)).not.toThrow();
      }),
      runs,
    );
  });

  it("test_no_op_when_agent_name_is_none", () => {
    fc.assert(
      fc.property(agentName, prio, (name, p) => {
        const router = makeRouter([
          new Route({ agentName: name, description: "d", dispatchPriority: p }),
        ]);
        const ctx = makeContext();
        const original = ctx.priority;
        router.stampPriority(null, ctx);
        expect(ctx.priority).toBe(original);
      }),
      runs,
    );
  });

  it("test_no_op_when_route_not_found", () => {
    fc.assert(
      fc.property(agentName, agentName, prio, (name, other, p) => {
        fc.pre(name !== other);
        const router = makeRouter([
          new Route({ agentName: name, description: "d", dispatchPriority: p }),
        ]);
        const ctx = makeContext();
        const original = ctx.priority;
        router.stampPriority(other, ctx);
        expect(ctx.priority).toBe(original);
      }),
      runs,
    );
  });

  it("test_different_routes_have_different_priorities", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(agentName, prio), {
          minLength: 2,
          maxLength: 5,
          selector: (t) => t[0],
        }),
        (pairs) => {
          const router = makeRouter(
            pairs.map(([n, p]) => new Route({ agentName: n, description: n, dispatchPriority: p })),
          );
          for (const [n, p] of pairs) {
            const ctx = makeContext();
            router.stampPriority(n, ctx);
            expect(ctx.priority).toBe(p);
          }
        },
      ),
      runs,
    );
  });
});

describe("TestRouteDispatchPriorityDefault", () => {
  it("test_route_dispatch_priority_defaults_to_5", () => {
    fc.assert(
      fc.property(agentName, (n) => {
        expect(new Route({ agentName: n, description: "desc" }).dispatchPriority).toBe(5);
      }),
      runs,
    );
  });

  it("test_route_dispatch_priority_settable", () => {
    fc.assert(
      fc.property(agentName, prio, (n, p) => {
        expect(
          new Route({ agentName: n, description: "d", dispatchPriority: p }).dispatchPriority,
        ).toBe(p);
      }),
      runs,
    );
  });
});
