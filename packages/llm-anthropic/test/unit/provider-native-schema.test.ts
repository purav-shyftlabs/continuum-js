// Ported from tests/unit/llm/test_provider_native_schema.py @ continuum 2.1.0 (fa2f7de)
//
// The Anthropic parts: the output schema is enforced through forced tool use (a tool whose
// input_schema is the schema, plus a forced tool_choice), real tool calling and streaming keep the
// prompt floor, and the forced answer is unwrapped back into content. Python's sync `complete` runs
// through `acomplete` here (spec 03 section 4.2). The OpenAI/Gemini parts are in @shyftlabs/continuum-llm-openai;
// the executor end-to-end class ports with 01-WP5.
import {
  defineOutputSchema,
  LLMConfig,
  outputJsonSchema,
  STRUCTURED_OUTPUT_TOOL,
  toOpenaiResponseFormat,
} from "@shyftlabs/continuum-llm";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AnthropicProvider } from "../../src/index.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const SCHEMA_FORMAT = toOpenaiResponseFormat(Review);
const MESSAGES = [{ role: "user", content: "The hotel was fantastic but expensive." }];
const CALLER_TOOL = {
  type: "function",
  function: { name: "search", description: "search", parameters: { type: "object" } },
};
const JSON_ONLY_LINE = "Respond with valid JSON only.";
const anthropic = () => new AnthropicProvider({ apiKey: "sk-test" });
const MODEL = "claude-sonnet-4-5";

describe("TestAnthropicForcedTool", () => {
  const kwargs = () =>
    anthropic().buildKwargs(
      MESSAGES,
      new LLMConfig({ model: MODEL, responseFormat: SCHEMA_FORMAT }),
      null,
      null,
      { enforceSchema: true },
    );

  it("test_declares_a_tool_whose_input_schema_is_the_output_schema", () => {
    const tools = kwargs().tools as Record<string, unknown>[];
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe(STRUCTURED_OUTPUT_TOOL);
    expect(tools[0]?.input_schema).toEqual(outputJsonSchema(Review));
  });

  it("test_forces_the_model_to_call_it", () => {
    expect(kwargs().tool_choice).toEqual({ type: "tool", name: STRUCTURED_OUTPUT_TOOL });
  });

  it("test_drops_the_prompt_only_fallback_line", () => {
    expect(String(kwargs().system ?? "")).not.toContain(JSON_ONLY_LINE);
  });

  it("test_json_mode_without_a_schema_still_uses_the_prompt_floor", () => {
    const cfg = new LLMConfig({ model: MODEL, jsonMode: true });
    const k = anthropic().buildKwargs(MESSAGES, cfg, null, null, { enforceSchema: true });
    expect(k).not.toHaveProperty("tools");
    expect(k.system).toContain(JSON_ONLY_LINE);
  });

  it("test_prompt_floor_survives_an_agent_with_no_instructions", () => {
    const cfg = new LLMConfig({ model: MODEL, jsonMode: true });
    const k = anthropic().buildKwargs([{ role: "user", content: "hi" }], cfg, null, null);
    expect(k.system).toBe(JSON_ONLY_LINE);
  });
});

describe("TestAnthropicLeavesRealToolCallingAlone", () => {
  const kwargsWithTools = () =>
    anthropic().buildKwargs(
      MESSAGES,
      new LLMConfig({ model: MODEL, responseFormat: SCHEMA_FORMAT }),
      [CALLER_TOOL],
      "auto",
      { enforceSchema: true },
    );

  it("test_callers_tools_survive_untouched", () => {
    expect((kwargsWithTools().tools as { name: string }[]).map((t) => t.name)).toEqual(["search"]);
  });

  it("test_tool_choice_is_not_forced_to_the_synthetic_tool", () => {
    expect(kwargsWithTools().tool_choice).toEqual({ type: "auto" });
  });

  it("test_falls_back_to_the_prompt_line", () => {
    expect(kwargsWithTools().system).toContain(JSON_ONLY_LINE);
  });
});

describe("TestAnthropicStreamingKeepsThePromptFloor", () => {
  // enforceSchema defaults to false; astream relies on that default.
  const streamKwargs = () =>
    anthropic().buildKwargs(
      MESSAGES,
      new LLMConfig({ model: MODEL, responseFormat: SCHEMA_FORMAT }),
      null,
      null,
    );

  it("test_no_synthetic_tool_on_the_streaming_path", () => {
    expect(streamKwargs()).not.toHaveProperty("tools");
  });

  it("test_prompt_floor_still_applies", () => {
    expect(streamKwargs().system).toContain(JSON_ONLY_LINE);
  });
});

const anthropicReply = (blocks: unknown[], stopReason = "tool_use") => ({
  id: "msg_1",
  content: blocks,
  stop_reason: stopReason,
  usage: { input_tokens: 1, output_tokens: 2 },
});
const toolUseBlock = (name: string, payload: Record<string, unknown>) => ({
  type: "tool_use",
  id: "toolu_1",
  name,
  input: payload,
});

describe("TestAnthropicUnwrapsTheStructuredAnswer", () => {
  const PAYLOAD = { sentiment: "mixed", score: 0.75, summary: "nice but pricey" };

  async function complete(
    reply: unknown,
    tools?: unknown[],
    toolChoice?: string,
    model?: LLMConfig,
  ) {
    const provider = anthropic();
    provider.client.messages.create = (async () => reply) as never;
    const cfg = model ?? new LLMConfig({ model: MODEL, responseFormat: SCHEMA_FORMAT });
    return provider.acomplete(MESSAGES, cfg, tools as never, toolChoice);
  }

  it("test_tool_arguments_become_the_response_content", async () => {
    const response = await complete(
      anthropicReply([toolUseBlock(STRUCTURED_OUTPUT_TOOL, PAYLOAD)]),
    );
    expect(JSON.parse(response.content as string)).toEqual(PAYLOAD);
  });

  it("test_the_synthetic_call_is_not_surfaced_as_a_tool_call", async () => {
    const response = await complete(
      anthropicReply([toolUseBlock(STRUCTURED_OUTPUT_TOOL, PAYLOAD)]),
    );
    expect(response.tool_calls).toBeFalsy();
  });

  it("test_finish_reason_reads_as_a_completed_answer", async () => {
    const response = await complete(
      anthropicReply([toolUseBlock(STRUCTURED_OUTPUT_TOOL, PAYLOAD)]),
    );
    expect(response.finish_reason).toBe("stop");
  });

  it("test_a_genuine_tool_call_is_left_alone", async () => {
    const response = await complete(
      anthropicReply([toolUseBlock("search", { q: "hotels" })]),
      [CALLER_TOOL],
      "auto",
      new LLMConfig({ model: MODEL }),
    );
    expect((response.tool_calls ?? []).map((tc) => tc.function.name)).toEqual(["search"]);
  });

  it("test_async_path_unwraps_identically", async () => {
    const response = await complete(
      anthropicReply([toolUseBlock(STRUCTURED_OUTPUT_TOOL, PAYLOAD)]),
    );
    expect(JSON.parse(response.content as string)).toEqual(PAYLOAD);
    expect(response.tool_calls).toBeFalsy();
  });
});

describe("TestProvidersDeclareTheirCapability", () => {
  it("test_anthropic_can_enforce_a_schema", () => {
    expect(anthropic().supportsNativeSchema()).toBe(true);
    expect(AnthropicProvider.supportsNativeSchema()).toBe(true);
  });
});
