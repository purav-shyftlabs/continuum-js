// Ported from tests/unit/agent/test_workflow_temperature.py @ continuum 2.1.0 (fa2f7de)
// ParallelAgent's LLM merge reads its configurable temperature (no hardcoded literal) and passes it
// through to the merge call, including null, which LLMConfig must keep as "omit". Temperatures
// and branch outputs are generated.
import type { LLMConfig } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentResponse,
  BaseAgent,
  MergeStrategy,
  ParallelConfig,
  ResponseStatus,
} from "../../../src/index.js";
import { ParallelAgent, type WorkflowLlmClient } from "../../../src/workflow/index.js";
import { runs, text } from "./fake-runner.js";

function mockLlm() {
  const configs: LLMConfig[] = [];
  const client = {
    chat: async (_m: unknown, o: { config: LLMConfig }) => {
      configs.push(o.config);
      return { content: "merged", usage: null };
    },
  } as unknown as WorkflowLlmClient;
  return { client, configs };
}

const results = (a: string, b: string) =>
  new Map([
    ["a", new AgentResponse({ content: a, agentName: "a", status: ResponseStatus.SUCCESS })],
    ["b", new AgentResponse({ content: b, agentName: "b", status: ResponseStatus.SUCCESS })],
  ]);

const parallel = (summaryTemperature: number | null) =>
  new ParallelAgent({
    name: "merge-test",
    agents: [new BaseAgent({ name: "a" }), new BaseAgent({ name: "b" })],
    parallelConfig: new ParallelConfig({
      mergeStrategy: MergeStrategy.LLM_SUMMARIZE,
      summaryTemperature,
    }),
  });

describe("TestParallelMergeTemperature", () => {
  it("test_merge_uses_configured_temperature", async () => {
    await fc.assert(
      fc.asyncProperty(fc.double({ min: 0, max: 2, noNaN: true }), text, text, async (t, a, b) => {
        const { client, configs } = mockLlm();
        const out = await parallel(t).mergeResults(results(a, b), "tell me about the sky", client);
        expect(out).toBe("merged");
        expect(configs[0]?.temperature).toBe(t);
      }),
      runs,
    );
  });

  it("test_merge_temperature_none_is_omitted", async () => {
    const { client, configs } = mockLlm();
    await parallel(null).mergeResults(
      results("sun is hot", "moon is cold"),
      "tell me about the sky",
      client,
    );
    // The omission itself is the provider's job (each request builder skips a null temperature).
    expect(configs[0]?.temperature).toBeNull();
  });
});
