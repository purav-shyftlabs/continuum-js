// Ported from tests/unit/agent/test_workflow_verdict_parsing.py @ continuum 2.1.0 (fa2f7de)
// Verdict parsing tolerates how models format answers: any case, markdown emphasis, a leading bullet
// or quote, "=" for ":" and words after the value. The score is still read as 0.0-1.0 and clamped,
// and only a score field with a number counts. Noise prefixes and scores are also generated.
import { pyFloatRepr } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentResponse, BaseAgent } from "../../../src/index.js";
import {
  isPassVerdict,
  ReflectionAgent,
  SupervisedSequentialAgent,
} from "../../../src/workflow/index.js";
import { ctx, llm, runnerOf, worker } from "./iterative-fakes.js";

async function score(reply: string): Promise<[number | null, string]> {
  const sup = new SupervisedSequentialAgent({
    name: "sup",
    agents: [new BaseAgent({ name: "a", instructions: "x" })],
  });
  const [s, feedback] = await sup.scoreOutput(1, "a", "task", "text", llm(reply));
  return [s, feedback];
}

/** pytest's parameter id: newlines escaped. */
const pid = (s: string) => s.replace(/\n/g, "\\n");
const noise = fc.constantFrom("", "**", "> ", "- ", "  \n ", "# ", "`", "_ ", "* ");
const word = fc.stringMatching(/^[a-z ]{0,12}$/);

const READ: [string, number, string][] = [
  ["SCORE: 0.3\nFEEDBACK: needs a season word", 0.3, "needs a season word"],
  ["Score: 0.8\nFeedback: ok", 0.8, "ok"],
  ["score: 0.8\nfeedback: ok", 0.8, "ok"],
  ["**SCORE:** 0.8\n**FEEDBACK:** ok", 0.8, "ok"],
  ["**Score**: 0.75\n**Feedback**: fine", 0.75, "fine"],
  ["- SCORE: 0.6\n- FEEDBACK: thin", 0.6, "thin"],
  ["SCORE = 0.9\nFEEDBACK = good", 0.9, "good"],
  ["SCORE:0.9\nFEEDBACK:good", 0.9, "good"],
  ["SCORE: 0.9 (good)\nFEEDBACK: covers it", 0.9, "covers it"],
  ["Here is my evaluation.\nSCORE: 0.4\nFEEDBACK: vague", 0.4, "vague"],
  ["SCORE: .5\nFEEDBACK: half", 0.5, "half"],
];

describe("TestSupervisorScoreFormats", () => {
  it.each(READ.map((c) => [`${pid(c[0])}-${pyFloatRepr(c[1])}-${c[2]}`, ...c]))(
    "test_the_score_and_feedback_are_read[%s]",
    async (_id, reply, s, feedback) => {
      const [gotScore, gotFeedback] = await score(reply as string);
      expect(gotScore).toBeCloseTo(s as number);
      expect(gotFeedback).toBe(feedback);
    },
  );

  it("test_out_of_range_is_still_clamped", async () => {
    expect((await score("SCORE: 1.5\nFEEDBACK: x"))[0]).toBeCloseTo(1.0);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 10_000 }), noise, async (n, pre) => {
        const v = n / 100;
        expect((await score(`${pre}SCORE: ${v}\nFEEDBACK: x`))[0]).toBeCloseTo(Math.min(1, v));
      }),
      { numRuns: 30 },
    );
  });

  it.each(
    [
      "Looks decent to me.",
      "SCORE: high\nFEEDBACK: fine",
      "The score explanation: none given",
      "Scoreboard: 3\nFEEDBACK: x",
    ].map((r) => [pid(r), r]),
  )("test_a_reply_without_a_score_is_still_unscored[%s]", async (_id, reply) => {
    // No false positives: only a score field with a number counts.
    expect((await score(reply as string))[0]).toBeNull();
  });
});

describe("TestCritiqueVerdictFormats", () => {
  it.each(
    [
      "PASS",
      "Pass.",
      "pass",
      "**PASS**",
      "PASS - all three points are covered",
      "PASSED",
      "  \n PASS",
      "> PASS",
    ].map((v) => [pid(v), v]),
  )("test_these_are_passes[%s]", (_id, verdict) => {
    expect(isPassVerdict(verdict as string)).toBe(true);
    fc.assert(
      fc.property(noise, word, (pre, rest) => {
        expect(isPassVerdict(`${pre}${verdict} ${rest}`)).toBe(true);
      }),
      { numRuns: 20 },
    );
  });

  it.each(
    [
      "NEEDS IMPROVEMENT: add figures",
      "**NEEDS IMPROVEMENT**: add figures",
      "Needs improvement - missing the date",
      "Passable, but it misses the date",
      "The response is fine overall",
      "I would not pass this: it misses the date",
    ].map((v) => [v, v]),
  )("test_these_are_not[%s]", (_id, verdict) => {
    expect(isPassVerdict(verdict as string)).toBe(false);
    fc.assert(
      fc.property(noise, (pre) => {
        expect(isPassVerdict(`${pre}${verdict}`)).toBe(false);
      }),
      { numRuns: 20 },
    );
  });

  it("test_a_bold_pass_stops_after_one_attempt", async () => {
    // It used to read as NEEDS IMPROVEMENT and spend a retry.
    const runner = runnerOf(...[1, 2, 3].map((i) => new AgentResponse({ content: `draft ${i}` })));
    const result = await new ReflectionAgent({ name: "r", agent: worker() }).execute(
      "Summarise.",
      runner,
      ctx(),
      llm("**PASS**"),
    );
    expect(runner.runs).toHaveLength(1);
    expect(result.content).toBe("draft 1");
  });
});
