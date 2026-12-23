// TS-only: partialObjects on generated objects streamed as CONTENT_DELTA chunks.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { partialObjects, type StreamEventLike } from "../../src/partial-objects.js";

const object = fc
  .dictionary(fc.string(), fc.jsonValue())
  .map((v) => JSON.parse(JSON.stringify(v)) as Record<string, unknown>);

/** `text` cut into CONTENT_DELTA events at the given offsets, then RUN_END. */
function deltas(
  text: string,
  cuts: number[],
  end: Record<string, unknown> = {},
): StreamEventLike[] {
  const points = [...new Set(cuts.map((c) => c % (text.length + 1)))].sort((a, b) => a - b);
  const out: StreamEventLike[] = [{ type: "run_start", data: { input: "x" } }];
  let at = 0;
  for (const p of [...points, text.length]) {
    if (p > at) out.push({ type: "content_delta", data: { content: text.slice(at, p) } });
    at = p;
  }
  out.push({ type: "run_end", data: { content: text, turn_count: 1, ...end } });
  return out;
}

async function* from<T>(items: T[]): AsyncGenerator<T> {
  yield* items;
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("partialObjects (TS-only)", () => {
  it("yields distinct partials, then the full object as the final update", async () => {
    await fc.assert(
      fc.asyncProperty(
        object,
        fc.array(fc.nat(), { maxLength: 10 }),
        fc.constantFrom("", "Here:\n```json\n"),
        async (value, cuts, preamble) => {
          const fence = preamble ? "\n```" : "";
          const updates = await collect(
            partialObjects(from(deltas(`${preamble}${JSON.stringify(value)}${fence}`, cuts))),
          );
          const last = updates.at(-1);
          expect(last).toEqual({ done: true, object: value });
          const partials = updates.slice(0, -1).map((u) => JSON.stringify(u.object));
          expect(updates.slice(0, -1).every((u) => !u.done)).toBe(true);
          expect(new Set(partials).size).toBe(partials.length);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("validates the final object with a zod schema or an OutputSchema-like { schema }", async () => {
    const schema = z.object({ title: z.string(), tags: z.array(z.string()) });
    await fc.assert(
      fc.asyncProperty(
        fc.string(),
        fc.array(fc.string()),
        fc.array(fc.nat()),
        async (title, tags, cuts) => {
          const text = JSON.stringify({ title, tags });
          for (const s of [schema, { schema }]) {
            const updates = await collect(partialObjects(from(deltas(text, cuts)), s));
            expect(updates.at(-1)).toEqual({ done: true, object: { title, tags } });
          }
          const bad = JSON.stringify({ title: tags.length });
          await expect(collect(partialObjects(from(deltas(bad, cuts)), schema))).rejects.toThrow();
        },
      ),
      { numRuns: 30 },
    );
  });

  it("prefers RUN_END structured_output and gives no final update after RUN_ERROR", async () => {
    await fc.assert(
      fc.asyncProperty(object, object, async (streamed, structured) => {
        const text = JSON.stringify(streamed);
        const updates = await collect(
          partialObjects(from(deltas(text, [], { structured_output: structured }))),
        );
        expect(updates.at(-1)).toEqual({ done: true, object: structured });
        const failed = deltas(text.slice(0, -1), []);
        failed.splice(-1, 0, { type: "run_error", data: { error: "boom", error_type: "X" } });
        expect((await collect(partialObjects(from(failed)))).every((u) => !u.done)).toBe(true);
      }),
      { numRuns: 30 },
    );
  });

  it("the first complete object counts: text after it, braces included, is ignored", async () => {
    await fc.assert(
      fc.asyncProperty(object, fc.string(), fc.array(fc.nat()), async (value, tail, cuts) => {
        const text = `${JSON.stringify(value)}\n\nNote: {${tail}} }`;
        const updates = await collect(partialObjects(from(deltas(text, cuts))));
        expect(updates.at(-1)).toEqual({ done: true, object: value });
      }),
      { numRuns: 50 },
    );
  });

  it("a finished run with no complete JSON object throws a SyntaxError", async () => {
    await fc.assert(
      fc.asyncProperty(object, fc.stringMatching(/^[^{]*$/), async (value, prose) => {
        const json = JSON.stringify(value);
        for (const text of [prose, json.slice(0, -1), `${prose}${json.slice(0, -1)}`]) {
          await expect(collect(partialObjects(from(deltas(text, []))))).rejects.toThrow(
            SyntaxError,
          );
        }
      }),
      { numRuns: 30 },
    );
    await expect(
      collect(partialObjects(from([{ type: "run_end", data: { content: "" } }]))),
    ).rejects.toThrow(/not a complete JSON object/);
  });

  it("the runner's structured_output_error is thrown when it gave up on the output", async () => {
    await fc.assert(
      fc.asyncProperty(object, fc.string({ minLength: 1 }), async (value, reason) => {
        const events = deltas(JSON.stringify(value), [], {
          structured_output: null,
          structured_output_error: reason,
        });
        await expect(collect(partialObjects(from(events)))).rejects.toThrow(
          `Structured output unavailable: ${reason}`,
        );
      }),
      { numRuns: 20 },
    );
  });

  it("a stream that ends without RUN_END (stopped) gives partials but no final and no error", async () => {
    await fc.assert(
      fc.asyncProperty(object, fc.array(fc.nat()), async (value, cuts) => {
        const events = deltas(JSON.stringify(value), cuts).slice(0, -1);
        const updates = await collect(partialObjects(from(events)));
        expect(updates.every((u) => !u.done)).toBe(true);
      }),
      { numRuns: 20 },
    );
  });

  it("text resets at each tool call: only the last turn's JSON is the output", async () => {
    await fc.assert(
      fc.asyncProperty(object, object, async (first, last) => {
        const events: StreamEventLike[] = [
          { type: "content_delta", data: { content: JSON.stringify(first).slice(0, -1) } },
          { type: "tool_call_start", data: { tool_name: "t" } },
          { type: "tool_call_end", data: { tool_name: "t", result: "{}" } },
          { type: "content_delta", data: { content: 42 } }, // not text: ignored
          { type: "content_delta", data: { content: JSON.stringify(last) } },
          { type: "run_end", data: { content: 7, turn_count: 2 } }, // not text: the stream counts
        ];
        expect((await collect(partialObjects(from(events)))).at(-1)).toEqual({
          done: true,
          object: last,
        });
      }),
      { numRuns: 30 },
    );
  });

  it("no schema or a null schema gives the object unchecked", async () => {
    await fc.assert(
      fc.asyncProperty(object, async (value) => {
        for (const s of [undefined, null]) {
          const updates = await collect(partialObjects(from(deltas(JSON.stringify(value), [])), s));
          expect(updates.at(-1)).toEqual({ done: true, object: value });
        }
      }),
      { numRuns: 20 },
    );
  });

  it("breaking out early returns the source iterator", async () => {
    let returned = false;
    async function* source(): AsyncGenerator<StreamEventLike> {
      try {
        for (let i = 0; ; i++) yield { type: "content_delta", data: { content: `{"k${i}":1,` } };
      } finally {
        returned = true;
      }
    }
    for await (const u of partialObjects(source())) if (!u.done) break;
    expect(returned).toBe(true);
  });
});
