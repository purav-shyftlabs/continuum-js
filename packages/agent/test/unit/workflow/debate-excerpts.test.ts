// Ported from tests/unit/agent/test_debate_excerpts.py @ continuum 2.1.0 (fa2f7de)
// The judge must not silently receive half the debate: a truncation is logged at INFO with lengths
// only (never the arguments), and the excerpts are exactly `content[:limit] + "…"`. Lengths and
// limits are generated; the side text includes astral characters (lengths count code points).
import { LEVELS } from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BaseAgent } from "../../../src/index.js";
import { DebateAgent, DebateConfig } from "../../../src/workflow/index.js";

const SENTINEL = "ZZQX-DEBATE-CANARY";
const debate = (truncateChars: number | null = 2000): DebateAgent =>
  new DebateAgent({
    name: "debate-shop",
    proAgent: new BaseAgent({ name: "pro-premium", instructions: "argue for" }),
    conAgent: new BaseAgent({ name: "pro-budget", instructions: "argue against" }),
    judgeAgent: new BaseAgent({ name: "food-judge", instructions: "judge" }),
    debateConfig: new DebateConfig({ summariseArguments: false, truncateChars }),
  });
const unit = fc.constantFrom("p", "c", "é", "🙂", "日");
const limit = fc.integer({ min: 1, max: 300 });
const runs = { numRuns: 30 };

/** The "judge sees" lines logged while `fn` runs. */
async function cutLines(fn: () => Promise<unknown>) {
  const logged = captureLogs();
  await fn();
  return logged.records.filter((r) => r.getMessage().includes("judge sees"));
}

describe("TestTruncationIsReported", () => {
  it("test_a_cut_is_logged_with_what_the_judge_actually_sees", async () => {
    await fc.assert(
      fc.asyncProperty(limit, fc.nat(400), fc.nat(400), async (n, extraP, extraC) => {
        const [p, c] = [n + 1 + extraP, n + 1 + extraC];
        const lines = await cutLines(() => debate(n).prepareExcerpts("p".repeat(p), "c".repeat(c)));
        expect(lines).toHaveLength(1);
        const message = lines[0]?.getMessage() ?? "";
        expect(message).toContain(`${n} of ${p}`);
        expect(message).toContain(`${n} of ${c}`);
        expect(message).toContain(`truncate_chars=${n}`);
      }),
      runs,
    );
  });

  it("test_nothing_is_said_when_nothing_is_cut", async () => {
    await fc.assert(
      fc.asyncProperty(limit, fc.nat(300), fc.nat(300), async (n, p, c) => {
        const [pl, cl] = [Math.min(p, n), Math.min(c, n)];
        expect(
          await cutLines(() => debate(n).prepareExcerpts("p".repeat(pl), "c".repeat(cl))),
        ).toEqual([]);
      }),
      runs,
    );
  });

  it("test_one_side_cut_is_reported_honestly", async () => {
    await fc.assert(
      fc.asyncProperty(limit, fc.nat(300), fc.nat(300), async (n, extra, c) => {
        const [pl, cl] = [n + 1 + extra, Math.min(c, n)];
        const lines = await cutLines(() =>
          debate(n).prepareExcerpts("p".repeat(pl), "c".repeat(cl)),
        );
        const message = lines[0]?.getMessage() ?? "";
        expect(message).toContain(`${n} of ${pl}`);
        expect(message).toContain(`${cl} of ${cl}`);
      }),
      runs,
    );
  });

  it("test_no_limit_means_no_cut_and_no_line", async () => {
    await fc.assert(
      fc.asyncProperty(unit, fc.nat(3000), fc.nat(3000), async (u, p, c) => {
        let out: [string, string, unknown] = ["", "", null];
        const lines = await cutLines(async () => {
          out = await debate(null).prepareExcerpts(u.repeat(p), u.repeat(c));
        });
        expect([...out[0]]).toHaveLength(p);
        expect([...out[1]]).toHaveLength(c);
        expect(lines).toEqual([]);
      }),
      runs,
    );
  });

  it("test_it_carries_lengths_not_the_arguments", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 600 }), async (times) => {
        const logged = captureLogs();
        await debate().prepareExcerpts(SENTINEL.repeat(times), SENTINEL.repeat(times));
        expect(logged.records.every((r) => !r.getMessage().includes(SENTINEL))).toBe(true);
      }),
      { numRuns: 10 },
    );
  });

  it("test_it_is_at_info_like_its_summarise_sibling", async () => {
    await fc.assert(
      fc.asyncProperty(limit, fc.nat(200), async (n, extra) => {
        const lines = await cutLines(() =>
          debate(n).prepareExcerpts("p".repeat(n + 1 + extra), "c"),
        );
        expect(lines[0]?.levelno).toBe(LEVELS.INFO);
      }),
      runs,
    );
  });

  it("test_the_excerpts_themselves_are_unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(unit, limit, fc.nat(300), fc.nat(300), async (u, n, extra, c) => {
        const cl = Math.min(c, n);
        const [pro, con] = await debate(n).prepareExcerpts(u.repeat(n + 1 + extra), u.repeat(cl));
        expect(pro).toBe(`${u.repeat(n)}…`);
        expect(con).toBe(u.repeat(cl));
      }),
      runs,
    );
  });
});
