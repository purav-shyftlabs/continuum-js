// TS-only regression (no Python counterpart): fork resolves agent names from a stored trace as own
// registry keys, so a valid name that is also an Object.prototype member ("toString", "constructor",
// "__proto__", ...) is "not in registry" (Python's dict.get), never a built-in registered as an agent.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { DecisionStep, DecisionTrace, getTraceStore, StepKind } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { makeRunner, runs } from "./runner-fakes.js";

const prototypeNames = fc.constantFrom(
  ...Object.getOwnPropertyNames(Object.prototype).filter((n) => /^[A-Za-z0-9_-]+$/.test(n)),
);

afterEach(() => getTraceStore.cacheClear());

describe("ForkPrototypeAgentNames", () => {
  it("unregistered_prototype_name_is_not_in_registry", async () => {
    overrideSettings({ decisionTraceStore: "memory", decisionTraceEnabled: true });
    getTraceStore.cacheClear();
    const store = getTraceStore();
    await fc.assert(
      fc.asyncProperty(prototypeNames, async (name) => {
        const parent = new DecisionTrace({ runId: "p1", rootAgent: name });
        parent.steps.push(
          new DecisionStep({
            stepId: "s1",
            kind: StepKind.LLM_CALL,
            agentName: name,
            messagesSnapshot: [{ role: "user", content: "hi" }],
          }),
        );
        await store.save(parent);
        const runner = makeRunner();
        await expect(runner.fork("p1", "s1")).rejects.toThrow(
          `fork: agent '${name}' not in registry`,
        );
        expect(Object.hasOwn(runner._agentRegistry, name)).toBe(false);
      }),
      runs,
    );
  });
});
