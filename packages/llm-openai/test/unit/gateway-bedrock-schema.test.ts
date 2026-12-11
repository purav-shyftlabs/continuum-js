// Ported from tests/unit/llm/test_gateway_bedrock_schema.py @ continuum 2.1.0 (fa2f7de)
//
// Through the Smart Gateway, Bedrock drops `response_format` (its translation table has no entry for
// it), so the schema travels as a forced tool instead. Providers that honour response_format keep
// it. The payloads the forced tool answers with are generated.
import {
  defineOutputSchema,
  LLMConfig,
  type LLMConfigInit,
  outputJsonSchema,
  STRUCTURED_OUTPUT_TOOL,
  toOpenaiResponseFormat,
} from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GatewayProvider, OpenAIProvider } from "../../src/index.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const SCHEMA_FORMAT = toOpenaiResponseFormat(Review);
const SCHEMA = outputJsonSchema(Review);
const MESSAGES = [{ role: "user", content: "The hotel was fantastic but expensive." }];
const CALLER_TOOL = {
  type: "function",
  function: { name: "search", description: "search", parameters: { type: "object" } },
};
const BEDROCK = "bedrock/anthropic.claude-sonnet-4-5-v1:0";

const gateway = () =>
  new GatewayProvider({
    gatewayUrl: "http://localhost:8787/v1",
    apiKey: "ck-test",
    routerMode: "modest",
  });

function kwargs(
  model: string,
  {
    tools = null,
    enforceSchema = true,
    ...cfg
  }: { tools?: Record<string, unknown>[] | null; enforceSchema?: boolean } & LLMConfigInit = {},
) {
  const config = new LLMConfig({ model, responseFormat: SCHEMA_FORMAT, ...cfg });
  return gateway().buildKwargs(config, tools, null, { enforceSchema });
}

describe("TestBedrockGetsTheSchemaAsAForcedTool", () => {
  it("test_response_format_is_not_sent", () => {
    expect(kwargs(BEDROCK)).not.toHaveProperty("response_format");
  });

  it("test_the_schema_travels_as_a_tool", () => {
    const tools = kwargs(BEDROCK).tools as { function: Record<string, unknown> }[];
    expect(tools).toHaveLength(1);
    expect(tools[0]?.function.name).toBe(STRUCTURED_OUTPUT_TOOL);
    expect(tools[0]?.function.parameters).toEqual(SCHEMA);
  });

  it("test_the_call_is_forced", () => {
    expect(kwargs(BEDROCK).tool_choice).toEqual({
      type: "function",
      function: { name: STRUCTURED_OUTPUT_TOOL },
    });
  });

  it("test_bare_model_ids_under_bedrock_are_recognised", () => {
    expect(kwargs("bedrock/amazon.nova-pro-v1:0")).toHaveProperty("tools");
    fc.assert(
      fc.property(
        fc.constantFrom("bedrock", "Bedrock", "BEDROCK"),
        fc.string({ minLength: 1 }),
        (p, id) => {
          expect(kwargs(`${p}/${id}`)).toHaveProperty("tools");
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("TestProvidersThatHonourResponseFormatAreUntouched", () => {
  it.each(["anthropic/claude-opus-4-8", "google/gemini-2.5-flash", "openai/gpt-4o"])(
    "test_response_format_is_preserved[%s]",
    (model) => {
      const kw = kwargs(model);
      expect(kw.response_format).toEqual(SCHEMA_FORMAT);
      expect(kw).not.toHaveProperty("tools");
    },
  );

  it("test_tier_routing_keeps_response_format", () => {
    const kw = kwargs("auto/mid");
    expect(kw.response_format).toEqual(SCHEMA_FORMAT);
    expect(kw).not.toHaveProperty("tools");
  });
});

describe("TestTheCallersOwnToolsWin", () => {
  it("test_caller_tools_survive", () => {
    const tools = kwargs(BEDROCK, { tools: [CALLER_TOOL] }).tools as (typeof CALLER_TOOL)[];
    expect(tools.map((t) => t.function.name)).toEqual(["search"]);
  });

  it("test_no_forced_tool_choice", () => {
    expect(kwargs(BEDROCK, { tools: [CALLER_TOOL] })).not.toHaveProperty("tool_choice");
  });
});

describe("TestStreamingKeepsTheOldShape", () => {
  it("test_no_forced_tool_when_streaming", () => {
    expect(kwargs(BEDROCK, { enforceSchema: false })).not.toHaveProperty("tools");
  });
});

describe("TestBareJsonModeIsLeftAlone", () => {
  it("test_no_tool_invented", () => {
    const config = new LLMConfig({ model: "bedrock/amazon.nova-pro-v1:0", jsonMode: true });
    const kw = gateway().buildKwargs(config, null, null, { enforceSchema: true });
    expect(kw).not.toHaveProperty("tools");
    expect(kw.response_format).toEqual({ type: "json_object" });
  });
});

function openaiReply(toolName: string | null, args: string, content: string | null = null) {
  const toolCalls = toolName
    ? [{ id: "call_1", type: "function", function: { name: toolName, arguments: args } }]
    : null;
  return {
    id: "chatcmpl-1",
    model: BEDROCK,
    choices: [
      {
        message: { content, role: "assistant", tool_calls: toolCalls, refusal: null },
        finish_reason: "tool_calls",
        index: 0,
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  };
}

const payload = fc.record({
  sentiment: fc.string(),
  score: fc.double({ noNaN: true, noDefaultInfinity: true }),
  summary: fc.string(),
});

describe("TestTheAnswerComesBackAsContent", () => {
  async function complete(reply: unknown) {
    const provider = gateway();
    vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(reply as never);
    return provider.acomplete(
      MESSAGES,
      new LLMConfig({ model: BEDROCK, responseFormat: SCHEMA_FORMAT }),
    );
  }

  it("test_arguments_become_the_content", async () => {
    await fc.assert(
      fc.asyncProperty(payload, async (p) => {
        const response = await complete(openaiReply(STRUCTURED_OUTPUT_TOOL, JSON.stringify(p)));
        expect(JSON.parse(response.content as string)).toEqual(JSON.parse(JSON.stringify(p)));
      }),
      { numRuns: 20 },
    );
  });

  it("test_the_synthetic_call_is_hidden", async () => {
    const response = await complete(openaiReply(STRUCTURED_OUTPUT_TOOL, "{}"));
    expect(response.tool_calls).toBeFalsy();
  });

  it("test_finish_reason_reads_as_a_finished_answer", async () => {
    const response = await complete(openaiReply(STRUCTURED_OUTPUT_TOOL, "{}"));
    expect(response.finish_reason).toBe("stop");
  });

  it("test_a_real_tool_call_is_left_alone", async () => {
    const provider = gateway();
    vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(
      openaiReply("search", '{"q": "hotels"}') as never,
    );
    const response = await provider.acomplete(
      MESSAGES,
      new LLMConfig({ model: BEDROCK }),
      [CALLER_TOOL],
      "auto",
    );
    expect((response.tool_calls ?? []).map((tc) => tc.function.name)).toEqual(["search"]);
  });

  it("test_async_path_unwraps_identically", async () => {
    const provider = gateway();
    const create = vi.spyOn(provider.client.chat.completions, "create");
    await fc.assert(
      fc.asyncProperty(payload, async (p) => {
        create.mockResolvedValueOnce(
          openaiReply(STRUCTURED_OUTPUT_TOOL, JSON.stringify(p)) as never,
        );
        const response = await provider.acomplete(
          MESSAGES,
          new LLMConfig({ model: BEDROCK, responseFormat: SCHEMA_FORMAT }),
        );
        expect(JSON.parse(response.content as string)).toEqual(JSON.parse(JSON.stringify(p)));
        expect(response.tool_calls).toBeFalsy();
      }),
      { numRuns: 20 },
    );
  });
});

describe("TestDirectOpenAIIsUnaffected", () => {
  it("test_direct_openai_never_swaps", () => {
    const config = new LLMConfig({ model: "gpt-4o", responseFormat: SCHEMA_FORMAT });
    const kw = new OpenAIProvider({ apiKey: "sk-test" }).buildKwargs(config, null, null, {
      enforceSchema: true,
    });
    expect(kw.response_format).toEqual(SCHEMA_FORMAT);
    expect(kw).not.toHaveProperty("tools");
  });
});
