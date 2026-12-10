// TS-only: spec 03 section 5.3 `anthropic-split.test.ts`. AnthropicProvider.splitMessages over
// generated histories: the string-user-content replacement quirk, dropped roles, tool calls with
// bad arguments, and the system prompt forms. Exact output against Python is pinned by
// conformance/fixtures/llm-anthropic/split-messages.json.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../../src/index.js";

type Msg = Record<string, unknown>;
const split = (msgs: Msg[]) => new AnthropicProvider({ apiKey: "k" }).splitMessages(msgs);
const text = fc.string({ maxLength: 12 });

describe("splitMessages", () => {
  it("a tool result after a string user message replaces that message's text", () => {
    fc.assert(
      fc.property(text.filter(Boolean), text, text, (userText, id, result) => {
        const [, out] = split([
          { role: "user", content: userText },
          { role: "tool", tool_call_id: id, content: result },
        ]);
        expect(out).toEqual([
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: result || "" }],
          },
        ]);
      }),
    );
  });

  it("tool results merge into a list-content user message without mutating the input", () => {
    fc.assert(
      fc.property(fc.array(text, { minLength: 1, maxLength: 3 }), (ids) => {
        const userBlocks = [{ type: "text", text: "hi" }];
        const msgs: Msg[] = [
          { role: "user", content: userBlocks },
          ...ids.map((id) => ({ role: "tool", tool_call_id: id, content: "r" })),
        ];
        const [, out] = split(msgs);
        expect(out).toHaveLength(1);
        expect(out[0]?.content).toEqual([
          ...userBlocks,
          ...ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "r" })),
        ]);
        expect(userBlocks).toHaveLength(1);
      }),
    );
  });

  it("drops function, developer and unknown roles", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({ role: fc.constantFrom("function", "developer", "x", ""), content: text }),
        ),
        (msgs) => {
          expect(split(msgs)).toEqual([null, []]);
        },
      ),
    );
  });

  it("assistant tool calls become tool_use blocks; undecodable arguments become {}", () => {
    const args = fc.oneof(
      fc.dictionary(fc.string(), fc.jsonValue()).map((d) => {
        const raw = JSON.stringify(d);
        return { raw, input: JSON.parse(raw) as unknown };
      }),
      fc.constantFrom("", "{", "not json").map((raw) => ({ raw, input: {} })),
    );
    fc.assert(
      fc.property(
        text,
        fc.array(fc.tuple(text, text, args), { minLength: 1, maxLength: 3 }),
        (content, calls) => {
          const [, out] = split([
            {
              role: "assistant",
              content,
              tool_calls: calls.map(([id, name, a]) => ({
                id,
                function: { name, arguments: a.raw },
              })),
            },
          ]);
          const blocks = calls.map(([id, name, a]) => ({
            type: "tool_use",
            id,
            name,
            input: a.input,
          }));
          expect(out).toEqual([
            {
              role: "assistant",
              content: content ? [{ type: "text", text: content }, ...blocks] : blocks,
            },
          ]);
        },
      ),
    );
  });

  it("system messages: null when none, joined text, or blocks when any carries cache_control", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(text, fc.boolean()), { maxLength: 4 }), (systems) => {
        const msgs = systems.map(([content, cc]) =>
          cc
            ? { role: "system", content, cache_control: { type: "ephemeral" } }
            : { role: "system", content },
        );
        const [system] = split(msgs);
        const kept = systems.filter(([content]) => content);
        if (kept.length === 0) expect(system).toBeNull();
        else if (kept.some(([, cc]) => cc)) {
          expect(system).toEqual(
            kept.map(([t, cc]) =>
              cc
                ? { type: "text", text: t, cache_control: { type: "ephemeral" } }
                : { type: "text", text: t },
            ),
          );
        } else expect(system).toBe(kept.map(([t]) => t).join("\n\n"));
      }),
    );
  });
});
