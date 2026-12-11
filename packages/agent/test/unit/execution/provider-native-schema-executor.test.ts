// Ported from tests/unit/llm/test_provider_native_schema.py @ continuum 2.1.0 (fa2f7de)
// TestAnthropicStructuredOutputEndToEnd: the real Executor and the real LLMClient against a mocked
// Anthropic SDK. The schema goes out as a forced tool and comes back as a validated object in
// AgentResponse.structuredOutput, with the JSON in content too. Payloads are generated; the other
// classes are in @shyftlabs/continuum-llm-anthropic and @shyftlabs/continuum-llm-openai.
import {
  __registryForTests,
  defineOutputSchema,
  LLMClient,
  STRUCTURED_OUTPUT_TOOL,
} from "@shyftlabs/continuum-llm";
import { AnthropicProvider } from "@shyftlabs/continuum-llm-anthropic";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentConfig, BaseAgent, Executor, RunContext, RunState } from "../../../src/index.js";
import { runs } from "./executor-fakes.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const payloadArb = fc.record({
  sentiment: fc.string(),
  score: fc.integer({ min: -1000, max: 1000 }).map((n) => n / 4),
  summary: fc.string(),
});
const MESSAGES = [{ role: "user", content: "The hotel was fantastic but expensive." }];
const PREFIX = "claude-sonnet-4-5";

afterEach(() => {
  __registryForTests.providers.delete(PREFIX);
});

describe("TestAnthropicStructuredOutputEndToEnd", () => {
  it("test_agent_gets_a_validated_object_from_the_forced_tool", async () => {
    await fc.assert(
      fc.asyncProperty(payloadArb, async (payload) => {
        const provider = new AnthropicProvider({ apiKey: "sk-test" });
        const seen: Record<string, unknown> = {};
        provider.client.messages.create = (async (kwargs: Record<string, unknown>) => {
          Object.assign(seen, kwargs);
          return {
            id: "msg_1",
            content: [
              { type: "tool_use", id: "toolu_1", name: STRUCTURED_OUTPUT_TOOL, input: payload },
            ],
            stop_reason: "tool_use",
            usage: { input_tokens: 1, output_tokens: 2 },
          };
        }) as never;
        __registryForTests.providers.set(PREFIX, () => provider);

        const agent = new BaseAgent({
          name: "reviewer",
          model: PREFIX,
          instructions: "Analyze the review.",
          config: new AgentConfig({ logToSession: false, inputSanitization: false }),
          outputSchema: Review,
        });
        const runState = new RunState({ runId: "run-native" });
        runState.pushAgent("reviewer");
        const response = await new Executor({
          llmClient: new LLMClient({ enableLangfuse: false }),
        }).executeLoop(
          agent,
          MESSAGES.map((m) => ({ ...m })),
          new RunContext({ runId: "run-native", maxTurns: 3 }),
          runState,
        );

        // The schema went out as a forced tool, not as a vague prompt line...
        expect((seen.tool_choice as { name?: string }).name).toBe(STRUCTURED_OUTPUT_TOOL);
        // ...and came back as a validated object rather than salvaged prose.
        expect(response.structuredOutput).toEqual(payload);
        expect(response.structuredOutputError).toBeNull();
        // content carries the JSON too: callers read it directly.
        expect(JSON.parse(response.content)).toEqual(payload);
      }),
      runs,
    );
  });
});
