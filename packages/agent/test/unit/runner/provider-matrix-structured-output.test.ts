// Ported from tests/unit/llm/test_provider_matrix_structured_output.py @ continuum 2.1.0 (fa2f7de)
// Layer 2: each provider's characteristic structured-output shape recovers end to end through the
// real Executor, with no retry for a no-tool agent. Layer 1 (pure parse) is ported in
// packages/llm/test/unit. Layer 3: the same shapes streamed through runStream reach RUN_END.
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AgentConfig,
  BaseAgent,
  EventType,
  Executor,
  RunContext,
  RunState,
} from "../../../src/index.js";
import { collect, scriptedStream, streamRunner } from "./stream-fakes.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const EXPECTED = { sentiment: "mixed", score: 0.75, summary: "nice but pricey" };
const INNER = '{"sentiment": "mixed", "score": 0.75, "summary": "nice but pricey"}';

const PROVIDER_SHAPES: [string, string][] = [
  ["openai_clean_json", INNER],
  ["anthropic_prose_wrapped", `Sure! Here is the analysis you asked for:\n${INNER}`],
  ["anthropic_markdown_fenced", `\`\`\`json\n${INNER}\n\`\`\``],
  ["gemini_schema_name_wrapper", `{"Review": ${INNER}}`],
  ["gemini_fenced_wrapper", `\`\`\`json\n{"Review": ${INNER}}\n\`\`\``],
  ["anthropic_trailing_prose", `${INNER}\nLet me know if you'd like anything else.`],
];

/** Fake LLM returning one canned content (a provider's shaped answer). */
function oneShotLlm(content: string) {
  const llm = {
    calls: 0,
    chat: async () => {
      llm.calls += 1;
      return {
        content,
        tool_calls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        model: "m",
      };
    },
  };
  return llm;
}

async function run(content: string) {
  const llm = oneShotLlm(content);
  const rs = new RunState({ runId: "run-pm" });
  rs.pushAgent("reviewer");
  const agent = new BaseAgent({
    name: "reviewer",
    instructions: "Analyze the review.",
    config: new AgentConfig({ logToSession: false, inputSanitization: false }),
    outputSchema: Review,
  });
  const resp = await new Executor({ llmClient: llm }).executeLoop(
    agent,
    [{ role: "user", content: "The hotel was fantastic but expensive." }],
    new RunContext({ runId: "run-pm", maxTurns: 5 }),
    rs,
  );
  return { resp, calls: llm.calls };
}

describe("TestExecutorRecoversEveryProviderShape", () => {
  it.each(PROVIDER_SHAPES)("test_structured_output_populated[%s]", async (label, content) => {
    const { resp, calls } = await run(content);
    expect(resp.structuredOutput, `${label}: structured_output not built`).toEqual(EXPECTED);
    expect(resp.structuredOutputError).toBeNull();
    // A no-tool agent's constrained answer already parses: exactly one LLM call, no retry.
    expect(calls, `${label}: expected no retry`).toBe(1);
  });
});

describe("TestStreamingRecoversEveryProviderShape", () => {
  it.each(PROVIDER_SHAPES)("test_run_end_carries_structured_output[%s]", async (label, content) => {
    const { runner } = streamRunner({
      chatStream: scriptedStream([{ content, model: "m" }]),
      context: new RunContext({ runId: "run-pm", traceId: "trace-pm", maxTurns: 5 }),
      messages: [],
    });
    const agent = new BaseAgent({ name: "reviewer", instructions: "x", outputSchema: Review });
    const events = await collect(runner.runStream(agent, "The hotel was great but pricey."));
    const end = events.findLast((e) => e.type === EventType.RUN_END);
    expect(end?.data.structured_output, `${label}: RUN_END missing structured_output`).toEqual(
      EXPECTED,
    );
  });
});
