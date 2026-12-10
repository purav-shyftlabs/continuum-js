// Ported from tests/unit/llm/test_types.py @ continuum 2.1.0 (fa2f7de)
//
// Wire types and their toDict / SDK constructors. Python builds MagicMock SDK objects; here they are
// generated plain objects shaped like the openai SDK's.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ChatMessage,
  FunctionCall,
  FunctionDefinition,
  LLMResponse,
  StreamChunk,
  ToolCall,
  ToolDefinition,
  Usage,
} from "../../src/index.js";

const text = fc.string({ maxLength: 20 });
const fnCall = fc.record({ name: text, arguments: text });
const toolCall = fc.record({ id: text, type: fc.constant("function" as const), function: fnCall });
const count = fc.nat({ max: 100_000 });

describe("test_types", () => {
  describe("TestFunctionCall", () => {
    it("test_to_dict", () => {
      fc.assert(
        fc.property(fnCall, (fc_) => {
          expect(FunctionCall.toDict(FunctionCall.parse(fc_))).toEqual(fc_);
        }),
      );
    });
  });

  describe("TestToolCall", () => {
    it("test_to_dict", () => {
      fc.assert(
        fc.property(text, fnCall, (id, fn) => {
          const d = ToolCall.toDict(ToolCall.parse({ id, function: fn }));
          expect(d.id).toBe(id);
          expect(d.type).toBe("function");
          expect((d.function as { name: string }).name).toBe(fn.name);
        }),
      );
    });
  });

  describe("TestChatMessage", () => {
    it("test_to_dict_minimal", () => {
      fc.assert(
        fc.property(text, (content) => {
          expect(ChatMessage.toDict({ role: "user", content })).toEqual({ role: "user", content });
        }),
      );
    });

    it("test_to_dict_with_tool_calls", () => {
      fc.assert(
        fc.property(fc.array(toolCall, { maxLength: 4 }), text, (calls, content) => {
          const d = ChatMessage.toDict({ role: "assistant", content, tool_calls: calls });
          expect(d.tool_calls).toEqual(calls.map(ToolCall.toDict));
          expect(d.tool_calls).toHaveLength(calls.length);
        }),
      );
    });

    it("test_to_dict_with_tool_call_id", () => {
      fc.assert(
        fc.property(text, text, (content, id) => {
          expect(ChatMessage.toDict({ role: "tool", content, tool_call_id: id }).tool_call_id).toBe(
            id,
          );
        }),
      );
    });

    it("test_to_dict_with_name", () => {
      fc.assert(
        fc.property(text, text, (content, name) => {
          expect(ChatMessage.toDict({ role: "function", content, name }).name).toBe(name);
        }),
      );
    });

    it("test_to_dict_with_function_call", () => {
      fc.assert(
        fc.property(fnCall, (fn) => {
          const d = ChatMessage.toDict({ role: "assistant", function_call: fn });
          expect(d).toEqual({ role: "assistant", function_call: fn });
        }),
      );
    });
  });

  describe("TestFunctionDefinition", () => {
    it("test_to_dict", () => {
      fc.assert(
        fc.property(
          text,
          text.filter(Boolean),
          fc.dictionary(text, text, { minKeys: 1 }),
          (name, description, parameters) => {
            const d = FunctionDefinition.toDict({ name, description, parameters });
            expect(d).toEqual({ name, description, parameters });
          },
        ),
      );
    });

    it("test_to_dict_minimal", () => {
      fc.assert(
        fc.property(text, fc.constantFrom(undefined, null, ""), (name, description) => {
          expect(
            FunctionDefinition.toDict(FunctionDefinition.parse({ name, description })),
          ).toEqual({ name });
          expect(FunctionDefinition.toDict({ name, parameters: {} })).toEqual({ name });
        }),
      );
    });
  });

  describe("TestToolDefinition", () => {
    it("test_to_dict", () => {
      fc.assert(
        fc.property(text, text, (name, description) => {
          const d = ToolDefinition.toDict(
            ToolDefinition.parse({ function: { name, description } }),
          );
          expect(d.type).toBe("function");
          expect((d.function as { name: string }).name).toBe(name);
        }),
      );
    });
  });

  describe("TestUsage", () => {
    it("test_usage_model", () => {
      fc.assert(
        fc.property(count, count, (p, c) => {
          const u = Usage.parse({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
          expect(u.prompt_tokens).toBe(p);
          expect(u.total_tokens).toBe(p + c);
          expect(Usage.parse({})).toEqual({
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
          });
        }),
      );
    });
  });

  describe("TestLLMResponse", () => {
    it("test_from_openai_response", () => {
      fc.assert(
        fc.property(text, text, text, count, count, (id, model, content, p, c) => {
          const raw = {
            id,
            model,
            choices: [
              {
                message: { content, role: "assistant", tool_calls: null, function_call: null },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: p, completion_tokens: c, total_tokens: p + c },
          };
          const resp = LLMResponse.fromOpenaiResponse(raw);
          expect(resp.content).toBe(content);
          expect(resp.model).toBe(model);
          expect(resp.usage?.total_tokens).toBe(p + c);
          expect(resp.finish_reason).toBe("stop");
          expect(resp.raw_response).toEqual(raw);
          expect(resp.raw_response).not.toBe(raw);
        }),
      );
    });

    it("test_from_openai_response_with_tool_calls", () => {
      fc.assert(
        fc.property(text, fc.array(toolCall, { minLength: 1, maxLength: 4 }), (model, calls) => {
          const resp = LLMResponse.fromOpenaiResponse({
            id: "resp-2",
            model,
            choices: [
              {
                message: {
                  content: null,
                  role: "assistant",
                  tool_calls: calls,
                  function_call: null,
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: null,
          });
          expect(resp.tool_calls).toHaveLength(calls.length);
          expect(resp.tool_calls?.[0]?.function.name).toBe(calls[0]?.function.name);
          expect(resp.usage).toBeNull();
        }),
      );
    });

    it("test_from_openai_response_no_choices", () => {
      fc.assert(
        fc.property(text, fc.constantFrom([] as never[], null, undefined), (model, choices) => {
          const resp = LLMResponse.fromOpenaiResponse({
            id: "resp-3",
            model,
            choices,
            usage: null,
          });
          expect(resp.content).toBeNull();
          expect(resp.role).toBe("assistant");
          expect(resp.finish_reason).toBeNull();
        }),
      );
    });
  });

  describe("TestStreamChunk", () => {
    it("test_from_openai_chunk", () => {
      fc.assert(
        fc.property(text, text, (model, content) => {
          const chunk = StreamChunk.fromOpenaiChunk({
            id: "chunk-1",
            model,
            choices: [
              { delta: { content, role: "assistant", tool_calls: null }, finish_reason: null },
            ],
          });
          expect(chunk.content).toBe(content);
          expect(chunk.is_finished).toBe(false);
        }),
      );
    });

    it("test_from_openai_chunk_finished", () => {
      fc.assert(
        fc.property(fc.constantFrom("stop", "length", "tool_calls", "content_filter"), (reason) => {
          const chunk = StreamChunk.fromOpenaiChunk({
            id: "chunk-2",
            model: "gpt-4",
            choices: [
              { delta: { content: null, role: null, tool_calls: null }, finish_reason: reason },
            ],
          });
          expect(chunk.is_finished).toBe(true);
          expect(chunk.finish_reason).toBe(reason);
        }),
      );
    });
  });
});
