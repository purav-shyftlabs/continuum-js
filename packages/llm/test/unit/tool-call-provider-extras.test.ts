// Ported from tests/unit/llm/test_tool_call_provider_extras.py @ continuum 2.1.0 (fa2f7de)
//
// Tool calls must round-trip provider-specific fields (Gemini 3.x's thought_signature, and any
// future one). The types half; the provider accumulator tests port with 03-WP4. Signatures, names
// and extra keys are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ChatMessage, FunctionCall, LLMResponse, StreamChunk, ToolCall } from "../../src/index.js";

const signature = fc.string({ minLength: 1, maxLength: 40 });
/** Extra keys that are not the two known ones (and not integer-like: JS would reorder them). */
const extraKey = fc
  .string({ minLength: 1, maxLength: 12 })
  .filter((k) => !["name", "arguments", "__proto__"].includes(k) && !/^\d+$/.test(k));
const extras = fc.dictionary(extraKey, fc.oneof(fc.string(), fc.integer(), fc.boolean()), {
  maxKeys: 3,
});

/** An OpenAI-shaped completion carrying one tool call, as the gateway emits it. */
function openaiCompletion(functionFields: Record<string, unknown> = {}) {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 0,
    model: "google/gemini-3.5-flash",
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "sql_execute", arguments: '{"q": "select 1"}', ...functionFields },
            },
          ],
        },
      },
    ],
  };
}

describe("test_tool_call_provider_extras", () => {
  describe("TestNonStreamingRoundTrip", () => {
    it("test_signature_survives_parsing", () => {
      fc.assert(
        fc.property(signature, (sig) => {
          const response = LLMResponse.fromOpenaiResponse(
            openaiCompletion({ thought_signature: sig }),
          );
          expect(response.tool_calls?.[0]?.function.thought_signature).toBe(sig);
        }),
      );
    });

    it("test_signature_is_replayed_on_the_next_turn", () => {
      fc.assert(
        fc.property(signature, (sig) => {
          const response = LLMResponse.fromOpenaiResponse(
            openaiCompletion({ thought_signature: sig }),
          );
          const replayed = ToolCall.toDict(response.tool_calls?.[0] as ToolCall);
          const fn = replayed.function as Record<string, unknown>;
          expect(fn.thought_signature).toBe(sig);
          expect(fn.name).toBe("sql_execute");
          expect(replayed.id).toBe("call_1");
        }),
      );
    });

    it("test_assistant_message_carries_it_through_chatmessage", () => {
      fc.assert(
        fc.property(signature, (sig) => {
          const response = LLMResponse.fromOpenaiResponse(
            openaiCompletion({ thought_signature: sig }),
          );
          const message = ChatMessage.toDict({
            role: "assistant",
            tool_calls: response.tool_calls,
          });
          const calls = message.tool_calls as { function: Record<string, unknown> }[];
          expect(calls[0]?.function.thought_signature).toBe(sig);
        }),
      );
    });

    it("test_absent_extras_add_no_keys", () => {
      const response = LLMResponse.fromOpenaiResponse(openaiCompletion());
      expect(ToolCall.toDict(response.tool_calls?.[0] as ToolCall).function).toStrictEqual({
        name: "sql_execute",
        arguments: '{"q": "select 1"}',
      });
    });

    it("test_multiple_extras_are_all_preserved", () => {
      fc.assert(
        fc.property(signature, extras, (sig, more) => {
          const fields = { thought_signature: sig, ...more };
          const response = LLMResponse.fromOpenaiResponse(openaiCompletion(fields));
          const fn = ToolCall.toDict(response.tool_calls?.[0] as ToolCall).function;
          expect(fn).toEqual({ name: "sql_execute", arguments: '{"q": "select 1"}', ...fields });
          expect(Object.keys(fn as object)).toEqual(["name", "arguments", ...Object.keys(fields)]);
        }),
      );
    });
  });

  describe("TestStreamingRoundTrip", () => {
    it("test_stream_chunk_preserves_the_signature", () => {
      fc.assert(
        fc.property(signature, (sig) => {
          const parsed = StreamChunk.fromOpenaiChunk({
            id: "chatcmpl-1",
            model: "google/gemini-3.5-flash",
            choices: [
              {
                finish_reason: null,
                delta: {
                  content: null,
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "sql_execute", arguments: "{}", thought_signature: sig },
                    },
                  ],
                },
              },
            ],
          });
          expect(parsed.tool_calls?.[0]?.function.thought_signature).toBe(sig);
        }),
      );
    });
  });

  describe("TestConstructionIsUnaffected", () => {
    it("test_plain_construction_still_works", () => {
      fc.assert(
        fc.property(fc.string(), fc.string(), fc.string(), (id, name, args) => {
          const call = ToolCall.parse({ id, function: { name, arguments: args } });
          expect(ToolCall.toDict(call)).toStrictEqual({
            id,
            type: "function",
            function: { name, arguments: args },
          });
        }),
      );
    });

    it("test_extras_can_be_set_explicitly", () => {
      fc.assert(
        fc.property(signature, (sig) => {
          const call = FunctionCall.parse({ name: "f", arguments: "{}", thought_signature: sig });
          expect(FunctionCall.toDict(call).thought_signature).toBe(sig);
        }),
      );
    });
  });
});
