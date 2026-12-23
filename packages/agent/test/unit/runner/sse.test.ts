// TS-only: toResponse / toReadableStream over a real `runner.runStream(...)` (stubbed LLM): the SSE
// body holds one `data:` message per event in its toDict() wire form, the runner's RUN_ERROR path
// ends the body with no extra error message, and a cancelled body stops the run. Texts are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { BaseAgent, SSE_HEADERS, toReadableStream, toResponse } from "../../../src/index.js";
import { runs, words } from "./runner-fakes.js";
import { collectUntilError, scriptedStream, streamRunner } from "./stream-fakes.js";

const chunks = fc.array(fc.stringMatching(/^[A-Za-z .,\n]{1,8}$/), { minLength: 1, maxLength: 6 });
const agent = () => new BaseAgent({ name: "streamer", instructions: "x", model: "gpt-4o-mini" });
const wire = (e: { toDict(): unknown }): unknown => JSON.parse(JSON.stringify(e.toDict()));

/** Split an SSE body into its messages (every message here is `data:` or `event:` + `data:`). */
function messages(text: string): string[] {
  expect(text.endsWith("\n\n") || text === "").toBe(true);
  return text === "" ? [] : text.slice(0, -2).split("\n\n");
}

describe("SSE over runStream (TS-only)", () => {
  it("toResponse streams every runStream event as one data message, with SSE headers", async () => {
    await fc.assert(
      fc.asyncProperty(chunks, words, async (parts, input) => {
        const expected = await collectUntilError(
          streamRunner({
            chatStream: scriptedStream(parts.map((content) => ({ content }))),
          }).runner.runStream(agent(), input),
        );
        const { runner } = streamRunner({
          chatStream: scriptedStream(parts.map((content) => ({ content }))),
        });
        const res = toResponse(runner.runStream(agent(), input));
        expect(res.headers.get("content-type")).toBe(SSE_HEADERS["content-type"]);
        const got = messages(await res.text()).map((m) => {
          expect(m.startsWith("data: ")).toBe(true);
          return JSON.parse(m.slice(6)) as { type: string; data: unknown };
        });
        // Timestamps and ids differ between the two runs; types and payloads must not.
        const shape = (e: unknown) => {
          const { type, data } = e as { type: string; data: unknown };
          return { type, data };
        };
        expect(got.map(shape)).toEqual(expected.events.map(wire).map(shape));
      }),
      runs,
    );
  });

  it("a failing LLM call ends the body after RUN_ERROR and RUN_END, with no error message", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (message) => {
        const chatStream = vi.fn(async function* () {
          yield* [];
          throw new TypeError(message);
        });
        const { runner } = streamRunner({ chatStream });
        const text = await new Response(toReadableStream(runner.runStream(agent(), "hi"))).text();
        const got = messages(text);
        expect(got.every((m) => m.startsWith("data: "))).toBe(true);
        const types = got.map((m) => (JSON.parse(m.slice(6)) as { type: string }).type);
        expect(types.slice(-2)).toEqual(["run_error", "run_end"]);
      }),
      runs,
    );
  });

  it("cancelling the body stops the run before the LLM stream is drained", async () => {
    let pulled = 0;
    let finished = false;
    const chatStream = vi.fn(async function* () {
      try {
        for (;;) {
          pulled++;
          yield { content: "x" };
        }
      } finally {
        finished = true;
      }
    });
    const { runner, finalize } = streamRunner({ chatStream });
    const reader = toReadableStream(runner.runStream(agent(), "hi")).getReader();
    for (let i = 0; i < 4; i++) await reader.read();
    await reader.cancel();
    expect(finished).toBe(true);
    expect(pulled).toBeLessThan(10);
    expect(finalize).not.toHaveBeenCalled(); // early break: no finalize, as for a broken for-await
  });
});
