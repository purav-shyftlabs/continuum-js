// Ported from tests/unit/llm/test_model_routing_policy.py @ continuum 2.1.0 (fa2f7de)
// The executor and the runner publish the ambient policy context: executeLoop for its nested calls,
// run() for the whole run (so smart-layer and workflow chat() calls are gated too). The LLMClient
// gate classes are ported in packages/llm/test/unit/model-routing-policy.test.ts.
import { getActivePolicy, PolicyStore, settings } from "@shyftlabs/continuum-core";
import { ContextWindowManager } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  AgentResponse,
  BaseAgent,
  createRunContext,
  Executor,
  ResponseStatus,
  RunState,
} from "../../../src/index.js";
import { agentName, makeRunner, runs } from "./runner-fakes.js";

// A run counts tokens; the first count parses a BPE rank table (about 2 s, over 30 s on a loaded
// runtime). Pay that one-time setup cost here, not inside the first property test.
beforeAll(
  () =>
    void new ContextWindowManager().countTokens(
      [{ role: "user", content: "warm" }],
      settings.defaultLlmModel,
    ),
  120_000,
);

const labels = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), {
  minLength: 1,
  maxLength: 4,
});

describe("TestExecuteLoopPublishesAmbientPolicy", () => {
  it("test_execute_loop_sets_ambient_for_nested_calls", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, labels, async (name, ls) => {
        let captured: ReturnType<typeof getActivePolicy> = null;
        const ex = new Executor();
        const impl = vi.spyOn(ex, "_executeLoopImpl").mockImplementation(async () => {
          captured = getActivePolicy();
          return new AgentResponse({ content: "", agentName: name });
        });
        const agent = new BaseAgent({ name, instructions: "t", policyStore: new PolicyStore() });
        const ctx = createRunContext({ dataLabels: ls });
        await ex.executeLoop(agent, [], ctx, new RunState({ runId: "r" }));
        expect(impl).toHaveBeenCalledOnce();
        const ap = captured as ReturnType<typeof getActivePolicy>;
        expect(ap).not.toBeNull();
        expect(ap?.subject).toBe(name);
        expect(ap?.dataLabels).toEqual(new Set(ls));
        // And it's reset after executeLoop returns.
        expect(getActivePolicy()).toBeNull();
      }),
      runs,
    );
  });
});

describe("TestRunnerPublishesAmbientPolicyRunWide", () => {
  it("test_run_publishes_ambient_outside_execute_loop", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, labels, async (name, ls) => {
        const runner = makeRunner();
        let captured: ReturnType<typeof getActivePolicy> = null;
        vi.spyOn(runner._executor, "executeLoop").mockImplementation(
          async (agent) =>
            new AgentResponse({
              content: "ok",
              agentName: agent.name,
              status: ResponseStatus.SUCCESS,
            }),
        );
        // finalize runs after executeLoop returns (its nested ambient already reset), so a set
        // value here proves the run-level publish.
        vi.spyOn(runner._finalizer, "finalize").mockImplementation(async () => {
          captured = getActivePolicy();
        });
        const agent = new BaseAgent({ name, instructions: "t", config: new AgentConfig() });
        agent.policyStore = new PolicyStore();
        await runner.run(agent, "hello", { context: createRunContext({ dataLabels: ls }) });
        const ap = captured as ReturnType<typeof getActivePolicy>;
        expect(ap, "run() did not publish the ambient policy run-wide").not.toBeNull();
        expect(ap?.subject).toBe(name);
        expect(ap?.dataLabels).toEqual(new Set(ls));
        // Cleaned up once run() exits (finally).
        expect(getActivePolicy()).toBeNull();
      }),
      runs,
    );
  });
});
