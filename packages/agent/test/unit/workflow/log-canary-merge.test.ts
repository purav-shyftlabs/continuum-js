// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
// The workflow merge canaries: a merge prompt carries every branch's full output and the original
// request, logged at INFO, so it must go through logContent. Surrounding text is generated.
import {
  assertClean,
  CANARY,
  captureLogs,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, it } from "vitest";
import {
  AgentResponse,
  BaseAgent,
  MergeStrategy,
  ParallelConfig,
  ResponseStatus,
} from "../../../src/index.js";
import {
  ParallelAgent,
  ScatterAgent,
  type WorkflowLlmClient,
} from "../../../src/workflow/index.js";

const response = (content: string) =>
  new AgentResponse({ content, status: ResponseStatus.SUCCESS, agentName: "branch" });
/** An LLM client whose chat() answers, so the merge path runs to the end. */
const llmReturning = (content: string) =>
  ({ chat: async () => ({ content }) }) as unknown as WorkflowLlmClient;
const fan = () =>
  new ParallelAgent({
    name: "fan",
    agents: [new BaseAgent({ name: "a", instructions: "x" })],
    parallelConfig: new ParallelConfig({ mergeStrategy: MergeStrategy.LLM_SUMMARIZE }),
  });
const canary = fc.tuple(fc.string(), fc.string()).map(([b, a]) => `${b}${CANARY}${a}`);

describe("TestWorkflowMerge", () => {
  it("test_parallel_merge_prompt", async () => {
    await fc.assert(
      fc.asyncProperty(canary, async (content) => {
        overrideSettings({ logPromptContent: false });
        const logged = captureLogs();
        await fan().mergeResults(
          new Map([["a", response(content)]]),
          "summarise",
          llmReturning("done"),
        );
        assertClean(logged.text(), "parallel._merge_results");
      }),
      { numRuns: 10 },
    );
  });

  it("test_parallel_merge_carries_the_original_input", async () => {
    await fc.assert(
      fc.asyncProperty(canary, async (input) => {
        overrideSettings({ logPromptContent: false });
        const logged = captureLogs();
        await fan().mergeResults(new Map([["a", response("ok")]]), input, llmReturning("done"));
        assertClean(logged.text(), "parallel._merge_results(input)");
      }),
      { numRuns: 10 },
    );
  });

  it("test_scatter_merge_prompt", async () => {
    await fc.assert(
      fc.asyncProperty(canary, async (content) => {
        overrideSettings({ logPromptContent: false });
        const logged = captureLogs();
        const agent = new ScatterAgent({
          name: "scat",
          agents: [new BaseAgent({ name: "a", instructions: "x" })],
        });
        await agent.mergeResults(
          new Map([["a", response(content)]]),
          "summarise",
          llmReturning("done"),
        );
        assertClean(logged.text(), "scatter._merge_results");
      }),
      { numRuns: 10 },
    );
  });
});
