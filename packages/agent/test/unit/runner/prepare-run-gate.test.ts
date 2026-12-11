// Ported from tests/unit/llm/test_prepare_run_gate.py @ continuum 2.1.0 (fa2f7de)
// Message preparation (which can compress context with its own llm call) runs under the ambient
// policy, so that call is model-routing gated too. Agent names and labels are generated.
import { getActivePolicy, PolicyStore } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  AgentResponse,
  BaseAgent,
  createRunContext,
  ResponseStatus,
} from "../../../src/index.js";
import { agentName, makeRunner, runs } from "./runner-fakes.js";

describe("TestPrepareMessagesGated", () => {
  it("test_prepare_messages_runs_under_ambient_policy", async () => {
    const labels = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), {
      minLength: 1,
      maxLength: 3,
    });
    await fc.assert(
      fc.asyncProperty(agentName, labels, async (name, ls) => {
        const runner = makeRunner();
        let captured: ReturnType<typeof getActivePolicy> = null;
        vi.spyOn(runner._messageBuilder, "prepareMessages").mockImplementation(async () => {
          captured = getActivePolicy();
          return [[], 0];
        });
        vi.spyOn(runner._executor, "executeLoop").mockImplementation(
          async (agent) =>
            new AgentResponse({
              content: "ok",
              agentName: agent.name,
              status: ResponseStatus.SUCCESS,
            }),
        );
        vi.spyOn(runner._finalizer, "finalize").mockImplementation(async () => undefined);
        const agent = new BaseAgent({ name, instructions: "t", config: new AgentConfig() });
        agent.policyStore = new PolicyStore();
        await runner.run(agent, "hello", { context: createRunContext({ dataLabels: ls }) });
        const ap = captured as ReturnType<typeof getActivePolicy>;
        expect(
          ap,
          "prepare_messages ran without an ambient policy (compression ungated)",
        ).not.toBeNull();
        expect(ap?.subject).toBe(name);
        expect(ap?.dataLabels).toEqual(new Set(ls));
      }),
      runs,
    );
  });
});
