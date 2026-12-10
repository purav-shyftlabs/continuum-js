import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fakeToolCall, type RunStateLike, stubHandoff } from "../../src/fakes/tool-calls.js";

const name = fc.stringMatching(/^[a-z_]{1,12}$/);

describe("fakeToolCall", () => {
  it("builds a ToolCall whose arguments round-trip through JSON", () => {
    fc.assert(
      fc.property(
        name,
        fc.dictionary(fc.string(), fc.jsonValue()),
        fc.option(fc.string(), { nil: undefined }),
        (n, args, id) => {
          const tc = fakeToolCall(n, args, id);
          expect(tc).toMatchObject({
            id: id ?? `call_${n}`,
            type: "function",
            function: { name: n },
          });
          expect(JSON.parse(tc.function.arguments)).toEqual(JSON.parse(JSON.stringify(args)));
        },
      ),
    );
  });
});

describe("stubHandoff", () => {
  it("pushes the target and records reason/context from the call arguments", async () => {
    await fc.assert(
      fc.asyncProperty(
        name,
        fc.option(fc.string(), { nil: undefined }),
        fc.option(fc.string(), { nil: undefined }),
        async (target, reason, context) => {
          const pushed: string[] = [];
          const state: RunStateLike = { pushAgent: (a) => pushed.push(a), handoffChain: [] };
          const res = await stubHandoff().executeHandoff(
            { name: "triage" },
            target,
            fakeToolCall(`transfer_to_${target}`, { reason, context }),
            [],
            null,
            state,
          );
          expect(pushed).toEqual([target]);
          expect(state.handoffChain).toEqual([
            { to_agent: target, reason: reason ?? "Handoff requested", context: context ?? null },
          ]);
          expect(res).toMatchObject({ success: true, fromAgent: "triage", toAgent: target });
        },
      ),
    );
  });
});
