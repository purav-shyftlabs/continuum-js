// Ported from tests/unit/agent/test_structured_output_executor.py @ continuum 2.1.0 (fa2f7de)
// Structured output through the real Executor and a scripted LLM: a no-tool agent's constrained
// call, the formatting retry, soft and strict failure, the separate formatting call of a tool agent
// (with the full retry budget), and an agent without output_schema staying inert. Reviews are
// generated.
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentConfig, BaseAgent, StructuredOutputError } from "../../../src/index.js";
import { ctx, llmFrom, resp, runLoop, runs, stateWith } from "./executor-fakes.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const review = fc.record({
  sentiment: fc.string(),
  score: fc.integer({ min: -1000, max: 1000 }).map((n) => n / 8),
  summary: fc.string(),
});
const prose = fc.stringMatching(/^[A-Za-z ,.]{1,40}$/);

/** Python's _SeqLLM: the programmed contents in order, then "still not json". */
function seqLlm(contents: (string | null)[]) {
  return llmFrom((i) => resp(i < contents.length ? (contents[i] as string) : "still not json"));
}

function reviewer(o: { strict?: boolean; withSchema?: boolean; tools?: boolean } = {}): BaseAgent {
  const agent = new BaseAgent({
    name: "reviewer",
    instructions: "Analyze the review.",
    config: new AgentConfig({ logToSession: false, inputSanitization: false }),
    outputSchema: o.withSchema === false ? null : Review,
    outputSchemaStrict: o.strict ?? false,
  });
  // Pretend the agent has tools, so the main loop is NOT schema-constrained.
  if (o.tools) {
    vi.spyOn(agent, "getToolsForLlm").mockReturnValue([
      { type: "function", function: { name: "dummy" } },
    ]);
  }
  return agent;
}

const run = (llm: ReturnType<typeof seqLlm>, agent: BaseAgent) =>
  runLoop(llm, agent, { context: ctx(5, "run-so"), state: stateWith("reviewer") });

describe("TestNoToolAgent", () => {
  it("test_correct_json_populates_structured_output", async () => {
    await fc.assert(
      fc.asyncProperty(review, async (r) => {
        const llm = seqLlm([JSON.stringify(r)]);
        const out = await run(llm, reviewer());
        expect(Review.schema.parse(out.structuredOutput)).toEqual(r);
        expect(out.structuredOutputError).toBeNull();
        expect(llm.chat).toHaveBeenCalledTimes(1); // single constrained call, no retry
      }),
      runs,
    );
  });

  it("test_wrong_then_retry_succeeds", async () => {
    await fc.assert(
      fc.asyncProperty(review, async (r) => {
        const llm = seqLlm(['{"review_summary": {"x": 1}}', JSON.stringify(r)]);
        const out = await run(llm, reviewer());
        expect(out.structuredOutput).toEqual(r);
        expect(out.structuredOutputError).toBeNull();
        expect(llm.chat).toHaveBeenCalledTimes(2); // main + 1 formatting retry
      }),
      runs,
    );
  });

  it("test_always_wrong_soft_fail", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(prose, { minLength: 3, maxLength: 3 }), async (bad) => {
        const llm = seqLlm(bad);
        const out = await run(llm, reviewer({ strict: false }));
        expect(out.structuredOutput).toBeNull();
        expect(out.structuredOutputError).not.toBeNull();
        expect(out.content).toBe(bad[0]);
        // 1 constrained call (the primary attempt) + 1 retry = 2 total.
        expect(llm.chat).toHaveBeenCalledTimes(2);
      }),
      runs,
    );
  });

  it("test_always_wrong_strict_raises", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(prose, { minLength: 3, maxLength: 3 }), async (bad) => {
        const err = await run(seqLlm(bad), reviewer({ strict: true })).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(StructuredOutputError);
        expect(String(err)).toContain("Review");
      }),
      runs,
    );
  });
});

describe("TestToolAgent", () => {
  it("test_separate_formatting_call", async () => {
    await fc.assert(
      fc.asyncProperty(prose, review, async (p, r) => {
        const llm = seqLlm([p, JSON.stringify(r)]);
        const out = await run(llm, reviewer({ tools: true }));
        expect(out.structuredOutput).toEqual(r);
        expect(llm.chat).toHaveBeenCalledTimes(2); // unconstrained answer + formatting call
      }),
      runs,
    );
  });

  it("test_tool_agent_keeps_full_retry_budget", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(prose, { minLength: 3, maxLength: 3 }), async (bad) => {
        const llm = seqLlm(bad);
        const out = await run(llm, reviewer({ tools: true }));
        expect(out.structuredOutput).toBeNull();
        expect(out.structuredOutputError).not.toBeNull();
        expect(llm.chat).toHaveBeenCalledTimes(3); // unconstrained answer + 2 formatting attempts
      }),
      runs,
    );
  });
});

describe("TestNoSchemaInert", () => {
  it("test_no_output_schema_is_inert", async () => {
    await fc.assert(
      fc.asyncProperty(prose, async (answer) => {
        const llm = seqLlm([answer]);
        const out = await run(llm, reviewer({ withSchema: false }));
        expect(out.structuredOutput).toBeNull();
        expect(out.structuredOutputError).toBeNull();
        expect(out.content).toBe(answer);
        expect(llm.chat).toHaveBeenCalledTimes(1);
      }),
      runs,
    );
  });
});
