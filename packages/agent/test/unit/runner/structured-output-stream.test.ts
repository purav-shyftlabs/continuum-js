// Ported from tests/unit/agent/test_structured_output_stream.py @ continuum 2.1.0 (fa2f7de)
// runStream structured output, in parity with the non-streaming path: correct streamed JSON puts
// structured_output on RUN_END, a wrong-shaped stream is fixed by a blocking formatting call, and
// without an output schema nothing happens. Review values are generated.
import { pyDeepEqual } from "@shyftlabs/continuum-core";
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type AgentEvent, BaseAgent, EventType, RunContext } from "../../../src/index.js";
import { runs, words } from "./runner-fakes.js";
import { collect, scriptedStream, streamRunner } from "./stream-fakes.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const review = fc.record({
  sentiment: words,
  score: fc.double({ min: 0, max: 1, noNaN: true }),
  summary: words,
});

function reviewer(withSchema = true): BaseAgent {
  const agent = new BaseAgent({
    name: "reviewer",
    instructions: "Analyze.",
    model: "gpt-4o-mini",
    outputSchema: withSchema ? Review : null,
  });
  vi.spyOn(agent, "getToolsForLlm").mockReturnValue([]); // no tools: constrained final call
  return agent;
}

const runEndStructured = (events: AgentEvent[]): unknown =>
  [...events].reverse().find((e) => e.type === EventType.RUN_END)?.data.structured_output ?? null;

async function go(streamed: string, chat = vi.fn(), withSchema = true) {
  const { runner } = streamRunner({
    chatStream: scriptedStream([{ content: streamed, model: "m" }]),
    chat,
    context: new RunContext({ runId: "run-1", traceId: "trace-1", maxTurns: 5 }),
  });
  const events = await collect(
    runner.runStream(reviewer(withSchema), "The hotel was fantastic but expensive."),
  );
  return { events, chat };
}

describe("TestStreamingStructuredOutput", () => {
  it("test_correct_json_in_run_end", async () => {
    await fc.assert(
      fc.asyncProperty(review, async (r) => {
        const { events } = await go(JSON.stringify(r));
        const so = runEndStructured(events);
        // Serialized for transport as a plain object that validates against the schema.
        expect(pyDeepEqual(Review.schema.parse(so), r)).toBe(true);
      }),
      runs,
    );
  });

  it("test_wrong_then_blocking_formatting_call", async () => {
    await fc.assert(
      fc.asyncProperty(review, async (r) => {
        const chat = vi.fn(async () => ({
          content: JSON.stringify(r),
          tool_calls: [],
          model: "m",
        }));
        const { events } = await go('{"review_summary": {"x": 1}}', chat);
        expect(pyDeepEqual(Review.schema.parse(runEndStructured(events)), r)).toBe(true);
        expect(chat).toHaveBeenCalled(); // the formatting retry happened
        // Retries go out without priority/stagePriority (spec 01 §3.7).
        const options = (chat.mock.calls[0] as unknown[] | undefined)?.[1] as Record<
          string,
          unknown
        >;
        expect(options).not.toHaveProperty("priority");
        expect(options).not.toHaveProperty("stagePriority");
      }),
      runs,
    );
  });

  it("test_no_schema_is_inert", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (answer) => {
        const { events, chat } = await go(answer, vi.fn(), false);
        expect(runEndStructured(events)).toBeNull();
        expect(chat).not.toHaveBeenCalled(); // no formatting call
      }),
      runs,
    );
  });
});
