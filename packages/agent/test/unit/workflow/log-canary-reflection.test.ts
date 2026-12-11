// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
// The reflection canary: the critique prompt carries the model's own answer about the user, and the
// critique that comes back is the model writing about it. Neither reaches a log line; the verdict
// line still says PASS or NEEDS IMPROVEMENT (the SDK's own classification).
import {
  assertClean,
  CANARY,
  captureLogs,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { BaseAgent } from "../../../src/index.js";
import { ReflectionAgent, type WorkflowLlmClient } from "../../../src/workflow/index.js";

const llmReturning = (content: string) =>
  ({ chat: vi.fn(async () => ({ content, usage: null })) }) as unknown as WorkflowLlmClient;
const agent = () =>
  new ReflectionAgent({ name: "ref", agent: new BaseAgent({ name: "a", instructions: "x" }) });
const around = fc.tuple(fc.string(), fc.string());

describe("TestReflection", () => {
  it("test_the_critiqued_response", async () => {
    await fc.assert(
      fc.asyncProperty(around, async ([before, after]) => {
        overrideSettings({ logPromptContent: false });
        const logged = captureLogs();
        await agent().critique(`${before}${CANARY}${after}`, llmReturning('{"verdict": "ok"}'));
        assertClean(logged.text(), "reflection._critique");
      }),
      { numRuns: 10 },
    );
  });

  it("test_the_critique_verdict", async () => {
    // The reply direction: the critique model's own text about the draft.
    await fc.assert(
      fc.asyncProperty(around, async ([before, after]) => {
        overrideSettings({ logPromptContent: false });
        const logged = captureLogs();
        await agent().critique(
          "a draft",
          llmReturning(`NEEDS IMPROVEMENT: ${before}${CANARY}${after} is missing`),
        );
        assertClean(logged.text(), "reflection._critique verdict");
      }),
      { numRuns: 10 },
    );
  });

  it("test_the_verdict_line_still_says_pass_or_fail", async () => {
    overrideSettings({ logPromptContent: false });
    const logged = captureLogs();
    const a = agent();
    await a.critique("a draft", llmReturning(`NEEDS IMPROVEMENT: ${CANARY}`));
    await a.critique("a draft", llmReturning("PASS"));
    const verdictLines = logged.text().filter((l) => l.includes("CRITIQUE VERDICT"));
    expect(verdictLines[0]).toContain("outcome=NEEDS IMPROVEMENT");
    expect(verdictLines[1]).toContain("outcome=PASS");
  });
});
