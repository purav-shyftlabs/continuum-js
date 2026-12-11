// Ported from tests/unit/agent/test_workflow_check_failures.py @ continuum 2.1.0 (fa2f7de)
// A quality check that could not run is neither a pass nor a fail: when the critic or supervisor
// does not answer, the draft is kept, reported as unchecked (a WARNING, `scored: false` on the step
// span) and not retried. An empty agent output is a real verdict (0.0) and retries. Drafts,
// feedback and error texts are generated.
import { pyStrip } from "@shyftlabs/continuum-core";
import { SpanScope } from "@shyftlabs/continuum-observability";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AgentResponse } from "../../../src/index.js";
import { ReflectionAgent, SupervisedSequentialAgent } from "../../../src/workflow/index.js";
import { type FakeWorkflowRunner, text } from "./fake-runner.js";
import {
  ctx,
  type FakeLlm,
  llm,
  logsOf,
  runnerOf,
  useWorkflowContainer,
  WARNING,
  worker,
} from "./iterative-fakes.js";

useWorkflowContainer();

const reflector = () => new ReflectionAgent({ name: "reflector", agent: worker() });

async function reflect(client: FakeLlm, ...drafts: string[]) {
  const runner = runnerOf(...drafts);
  const logs = logsOf("continuum.agent.workflow.reflection");
  const result = await reflector().execute("Summarise the report.", runner, ctx(), client);
  return { result, runner, logs };
}

async function supervise(
  client: FakeLlm | null,
  ...outputs: string[]
): Promise<{
  result: AgentResponse;
  runner: FakeWorkflowRunner;
  logs: ReturnType<typeof logsOf>;
  spans: Record<string, unknown>[];
}> {
  const sup = new SupervisedSequentialAgent({ name: "sup", agents: [worker("step-a")] });
  const runner = runnerOf(...outputs);
  vi.spyOn(sup, "getLlm").mockReturnValue(client);
  const setOutput = vi.spyOn(SpanScope.prototype, "setOutput");
  const logs = logsOf("continuum.agent.workflow.supervised");
  const result = await sup.execute("Write a haiku.", runner, ctx());
  const spans = setOutput.mock.calls.map((c) => c[0] as Record<string, unknown>);
  setOutput.mockRestore();
  return { result, runner, logs, spans };
}

const draft = fc.stringMatching(/^[a-z][a-z ]{0,15}$/);
const runs = { numRuns: 10 };

describe("TestReflectionWhenTheCriticCannotAnswer", () => {
  it.each([
    ["critique-raises", () => llm(new Error("provider down"))],
    ["empty-reply", () => llm("")],
    ["whitespace-reply", () => llm("   \n")],
    ["no-content", () => llm(null)],
  ] as const)("test_the_draft_is_returned_unverified_not_passed[%s]", async (_id, make) => {
    await fc.assert(
      fc.asyncProperty(draft, async (d) => {
        const { result, runner, logs } = await reflect(make(), d, "draft 2", "draft 3");
        expect(result.content).toBe(d);
        // Nothing to improve on: no retry.
        expect(runner.runs).toHaveLength(1);
        // An unanswered critique must not be logged as a pass.
        expect(logs.messages().some((m) => m.includes("critique passed"))).toBe(false);
        expect(logs.messages(WARNING).some((m) => m.includes("unverified"))).toBe(true);
      }),
      runs,
    );
  });

  it("test_critique_reports_no_verdict_rather_than_pass", async () => {
    const timeout = Object.assign(new Error(""), { name: "TimeoutError" });
    expect((await reflector().critique("draft", llm(timeout))).verdict).toBeNull();
  });

  it("test_an_empty_reply_is_no_verdict_either", async () => {
    expect((await reflector().critique("draft", llm(""))).verdict).toBeNull();
  });
});

describe("TestReflectionStillWorksWhenTheCriticAnswers", () => {
  it("test_pass_stops_after_one_attempt", async () => {
    const { runner, logs } = await reflect(llm("PASS"), "draft 1", "draft 2");
    expect(runner.runs).toHaveLength(1);
    expect(logs.messages().some((m) => m.includes("critique passed"))).toBe(true);
  });

  it("test_needs_improvement_retries_with_the_feedback", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (feedback) => {
        const { result, runner } = await reflect(
          llm(`NEEDS IMPROVEMENT: ${feedback}`, "PASS"),
          "draft 1",
          "draft 2",
        );
        expect(runner.runs).toHaveLength(2);
        expect(runner.runs[1]?.input).toContain(pyStrip(feedback));
        expect(result.content).toBe("draft 2");
      }),
      runs,
    );
  });
});

describe("TestSupervisedWhenTheSupervisorCannotScore", () => {
  const unscored: [string, () => FakeLlm | null][] = [
    ["supervisor-raises", () => llm(new Error("provider down"))],
    ["no-score-line", () => llm("Looks decent to me.")],
    ["score-not-a-number", () => llm("SCORE: high\nFEEDBACK: fine")],
    ["no-llm-client", () => null],
  ];
  it.each(unscored)("test_the_output_is_kept_unscored_and_not_retried[%s]", async (_id, make) => {
    const { result, runner, logs, spans } = await supervise(
      make(),
      "haiku 1",
      "haiku 2",
      "haiku 3",
    );
    // A retry has no feedback to act on.
    expect(runner.runs).toHaveLength(1);
    expect(result.content).toBe("haiku 1");
    expect(spans.some((s) => s.scored === false)).toBe(true);
    expect(logs.messages(WARNING).some((m) => m.includes("unscored"))).toBe(true);
  });

  it("test_an_error_is_never_fed_to_the_worker_as_feedback", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[A-Z][A-Z-]{5,20}$/), async (secret) => {
        const { runner } = await supervise(llm(new Error(secret)), "haiku 1", "haiku 2");
        for (const call of runner.runs) expect(call.input).not.toContain(secret);
      }),
      runs,
    );
  });

  it("test_score_output_reports_no_score", async () => {
    const sup = new SupervisedSequentialAgent({ name: "sup", agents: [worker()] });
    const [score] = await sup.scoreOutput(1, "a", "task", "text", llm("no score here"));
    expect(score).toBeNull();
  });
});

describe("TestSupervisedStillScoresRealVerdicts", () => {
  it("test_an_empty_output_is_a_failing_score_and_retries", async () => {
    // Empty output is a verdict, not an unanswered check.
    const { runner } = await supervise(llm("SCORE: 0.9\nFEEDBACK: good"), "", "haiku 2");
    expect(runner.runs).toHaveLength(2);
    expect(runner.runs[1]?.input.toLowerCase()).toContain("empty");
  });

  it("test_a_low_score_retries_with_the_supervisors_feedback", async () => {
    await fc.assert(
      fc.asyncProperty(draft, async (feedback) => {
        const { result, runner, spans } = await supervise(
          llm(`SCORE: 0.3\nFEEDBACK: ${feedback}`, "SCORE: 0.9\nFEEDBACK: good"),
          "haiku 1",
          "haiku 2",
        );
        expect(runner.runs).toHaveLength(2);
        expect(runner.runs[1]?.input).toContain(pyStrip(feedback));
        expect(result.content).toBe("haiku 2");
        expect(spans.some((s) => s.success === true && (s.scored ?? true))).toBe(true);
      }),
      runs,
    );
  });

  it("test_a_passing_score_is_scored", async () => {
    const { runner, spans } = await supervise(llm("SCORE: 0.8\nFEEDBACK: ok"), "haiku 1");
    expect(runner.runs).toHaveLength(1);
    expect(spans.some((s) => s.success === true && (s.scored ?? true))).toBe(true);
  });
});
