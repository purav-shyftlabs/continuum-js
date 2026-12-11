// TS-only: spec 03 section 3.4 wire rules with no direct Python test: optional-key omission, the
// Anthropic constructors (last text block wins, json.dumps arguments, both finish maps) and the
// streaming tool-call defaults.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ChatMessage, LLMResponse, StreamChunk } from "../../src/index.js";

const text = fc.string({ maxLength: 12 });
const opt = fc.option(text, { nil: undefined }).chain((v) => fc.constantFrom(v, null));
const KEYS = ["content", "name", "tool_calls", "tool_call_id", "function_call"] as const;

describe("ChatMessage.toDict", () => {
  it("emits role, then exactly the non-null fields, in Python's order", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("system", "user", "assistant", "tool", "function" as const),
        opt,
        opt,
        opt,
        fc.option(
          fc.array(
            fc.record({
              id: text,
              type: fc.constant("function" as const),
              function: fc.record({ name: text, arguments: text }),
            }),
            { maxLength: 2 },
          ),
        ),
        fc.option(fc.record({ name: text, arguments: text })),
        (role, content, name, toolCallId, toolCalls, functionCall) => {
          const m: ChatMessage = {
            role,
            content,
            name,
            tool_call_id: toolCallId,
            tool_calls: toolCalls,
            function_call: functionCall,
          };
          const d = ChatMessage.toDict(m);
          const present = KEYS.filter((k) => m[k] != null);
          expect(Object.keys(d)).toEqual(["role", ...present]);
        },
      ),
    );
  });
});

const block = fc.oneof(
  fc.record({ type: fc.constant("text"), text }),
  fc.record({
    type: fc.constant("tool_use"),
    id: text,
    name: text,
    input: fc.dictionary(text, fc.oneof(text, fc.integer(), fc.boolean())),
  }),
);
const stop = fc.constantFrom(
  "end_turn",
  "tool_use",
  "max_tokens",
  "stop_sequence",
  "pause_turn",
  null,
);

describe("Anthropic constructors", () => {
  it("LLMResponse: last text wins, tool_use arguments are json.dumps(input), usage sums", () => {
    fc.assert(
      fc.property(
        fc.array(block, { maxLength: 5 }),
        stop,
        fc.nat(),
        fc.nat(),
        (content, stopReason, i, o) => {
          const r = LLMResponse.fromAnthropicResponse(
            {
              id: "msg",
              content,
              usage: { input_tokens: i, output_tokens: o },
              stop_reason: stopReason,
            },
            "claude-x",
          );
          const texts = content.filter((b) => b.type === "text");
          const uses = content.filter((b) => b.type === "tool_use");
          expect(r.content).toBe(texts.length ? (texts.at(-1) as { text: string }).text : null);
          expect(r.tool_calls).toEqual(
            uses.length
              ? uses.map((b) => ({
                  id: b.id,
                  type: "function",
                  function: { name: b.name, arguments: pyJsonDumps(b.input) },
                }))
              : null,
          );
          expect(r.usage).toEqual({ prompt_tokens: i, completion_tokens: o, total_tokens: i + o });
          const map: Record<string, string> = {
            end_turn: "stop",
            tool_use: "tool_calls",
            max_tokens: "length",
            stop_sequence: "stop",
          };
          expect(r.finish_reason).toBe(
            stopReason === null ? null : (map[stopReason] ?? stopReason),
          );
          expect(r.raw_response).toBeNull();
          expect(r.function_call).toBeNull();

          const chunk = StreamChunk.fromAnthropicResponse(
            { content, stop_reason: stopReason },
            "claude-x",
          );
          expect(chunk).toMatchObject({
            id: null,
            content: null,
            is_finished: true,
            model: "claude-x",
          });
          expect(chunk.tool_calls).toEqual(r.tool_calls);
          // The streaming map has no stop_sequence entry: it passes through.
          expect(chunk.finish_reason).toBe(
            stopReason === "stop_sequence" ? "stop_sequence" : r.finish_reason,
          );
        },
      ),
    );
  });
});

describe("StreamChunk.fromOpenaiChunk tool-call deltas", () => {
  it("defaults missing fields, skips deltas without a function, and is null when none remain", () => {
    const delta = fc.record({
      id: fc.option(text),
      type: fc.option(fc.constant("function")),
      function: fc.option(fc.record({ name: fc.option(text), arguments: fc.option(text) })),
    });
    fc.assert(
      fc.property(fc.array(delta, { maxLength: 4 }), (calls) => {
        const chunk = StreamChunk.fromOpenaiChunk({
          id: "c",
          model: "m",
          choices: [{ delta: { tool_calls: calls }, finish_reason: null }],
        });
        const kept = calls.filter((c) => c.function);
        expect(chunk.tool_calls).toEqual(
          kept.length
            ? kept.map((c) => ({
                id: c.id || "",
                type: "function",
                function: { name: c.function?.name || "", arguments: c.function?.arguments || "" },
              }))
            : null,
        );
      }),
    );
  });
});
