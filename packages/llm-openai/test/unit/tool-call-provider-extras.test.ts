// Ported from tests/unit/llm/test_tool_call_provider_extras.py @ continuum 2.1.0 (fa2f7de)
//
// The provider-accumulator half (the types half is in packages/llm). OpenAI and Gemini share one
// accumulator (Python duplicates it per provider); both tests drive it through the provider's
// stream, so the extras must survive delta merging. Signatures, names and split points are generated.
import { LLMConfig, type StreamChunk } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  accumulateToolCall,
  buildToolCallsFromAcc,
  GeminiProvider,
  OpenAIProvider,
  type ToolCallAcc,
} from "../../src/index.js";

const signature = fc.string({ minLength: 1, maxLength: 40 });
const name = fc.string({ minLength: 2, maxLength: 20 });

function delta(index: number, id: string | null, fn: Record<string, unknown>) {
  return {
    id: "c",
    model: "m",
    choices: [
      {
        finish_reason: null,
        delta: { content: null, role: "assistant", tool_calls: [{ index, id, function: fn }] },
      },
    ],
  };
}

async function streamToolCalls(
  provider: OpenAIProvider | GeminiProvider,
  chunks: unknown[],
  model: string,
) {
  async function* gen() {
    yield* chunks;
  }
  vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(gen() as never);
  const out: StreamChunk[] = [];
  for await (const c of provider.astream(
    [{ role: "user", content: "q" }],
    new LLMConfig({ model }),
  ))
    out.push(c);
  return out.at(-1)?.tool_calls ?? [];
}

describe("TestStreamingRoundTrip", () => {
  it("test_openai_provider_accumulator_preserves_the_signature", async () => {
    await fc.assert(
      fc.asyncProperty(name, fc.nat(), signature, async (n, cut, sig) => {
        const at = 1 + (cut % (n.length - 1));
        // The signature arrives on the first delta; later deltas carry only argument text.
        const acc = new Map<number, ToolCallAcc>();
        accumulateToolCall(acc, {
          index: 0,
          id: "call_1",
          function: { name: n.slice(0, at), arguments: "{}", thought_signature: sig },
        });
        accumulateToolCall(acc, {
          index: 0,
          id: null,
          function: { name: n.slice(at), arguments: '{"q":1}' },
        });
        const built = buildToolCallsFromAcc(acc);
        expect(built[0]?.function.name).toBe(n);
        expect(built[0]?.function.thought_signature).toBe(sig);

        const streamed = await streamToolCalls(
          new OpenAIProvider({ apiKey: "k" }),
          [
            delta(0, "call_1", { name: n.slice(0, at), arguments: "{}", thought_signature: sig }),
            delta(0, null, { name: n.slice(at), arguments: '{"q":1}' }),
          ],
          "gpt-4o",
        );
        expect(streamed[0]?.function).toEqual({
          name: n,
          arguments: '{}{"q":1}',
          thought_signature: sig,
        });
      }),
      { numRuns: 30 },
    );
  });

  it("test_gemini_provider_accumulator_preserves_the_signature", async () => {
    await fc.assert(
      fc.asyncProperty(name, signature, async (n, sig) => {
        const streamed = await streamToolCalls(
          new GeminiProvider({ apiKey: "k" }),
          [delta(0, "call_1", { name: n, arguments: "{}", thought_signature: sig })],
          "gemini/gemini-2.5-flash",
        );
        expect(streamed[0]?.function.thought_signature).toBe(sig);
        expect(streamed[0]?.function.name).toBe(n);
      }),
      { numRuns: 30 },
    );
  });
});
