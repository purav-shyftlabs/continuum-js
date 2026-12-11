// Ported from tests/e2e/test_decision_trace_streaming.py @ continuum 2.1.0 (fa2f7de)
//
// Streaming runs capture the decision trace with a real LLM and Redis: the same steps as a
// non-streamed run, live DECISION_STEP events, and a forkable streamed run.
import { getTraceStore, StepKind } from "@shyftlabs/continuum-trace";
import { describe, expect, it } from "vitest";
import { AgentRunner, BaseAgent, EventType } from "../../src/index.js";
import { live, noMemory, noSession, traceCheckpointEnabled } from "./live.js";

type Dict = Record<string, unknown>;

const answerer = () =>
  new BaseAgent({
    name: "answerer",
    instructions: "Answer in one short sentence.",
    memoryConfig: noMemory(),
    config: noSession(),
  });

/** Consume a stream up to RUN_END; returns the last run id and the DECISION_STEP payloads. */
async function drain(runner: AgentRunner, agent: BaseAgent, prompt: string) {
  let runId: string | null = null;
  const decisions: Dict[] = [];
  for await (const ev of runner.runStream(agent, prompt)) {
    runId = ev.runId;
    if (ev.type === EventType.DECISION_STEP) decisions.push(ev.data);
    if (ev.type === EventType.RUN_END) break;
  }
  return { runId, decisions };
}

describe("TestStreamingTraceE2E", () => {
  it(
    "test_streaming_records_and_matches_nonstreaming",
    live(async () => {
      traceCheckpointEnabled();
      const runner = new AgentRunner();
      const store = getTraceStore();
      const prompt = "What is the capital of France?";

      const resp = await runner.run(answerer(), prompt);
      const base = await store.get(resp.runId);
      expect(base).not.toBeNull();
      const baseKinds = base?.steps.map((s) => s.kind);

      const { runId } = await drain(runner, answerer(), prompt);
      expect(runId).not.toBeNull();
      const streamed = await store.get(runId as string);
      expect(streamed, "streaming run persisted no trace (S1 regression)").not.toBeNull();
      const streamedKinds = streamed?.steps.map((s) => s.kind);
      expect(streamedKinds).toEqual(baseKinds);
      expect(streamedKinds).toEqual(["llm_call"]);
      const llmStep = streamed?.steps.find((s) => s.kind === StepKind.LLM_CALL);
      expect(llmStep?.messagesSnapshot?.length, "streamed step has no checkpoint").toBeTruthy();

      await store.delete(resp.runId);
      await store.delete(runId as string);
    }),
  );

  it(
    "test_decision_step_events_streamed_live",
    live(async () => {
      traceCheckpointEnabled();
      const { runId, decisions } = await drain(new AgentRunner(), answerer(), "What is 2 + 2?");
      expect(decisions.length, "no DECISION_STEP events emitted during the stream").toBeGreaterThan(
        0,
      );
      const llm = decisions.filter((d) => d.kind === "llm_call");
      expect(llm.length).toBeGreaterThan(0);
      expect(llm.at(-1)?.forkable).toBe(true);
      if (runId) await getTraceStore().delete(runId);
    }),
  );

  it(
    "test_streamed_run_is_forkable",
    live(async () => {
      traceCheckpointEnabled();
      const agent = answerer();
      const runner = new AgentRunner();
      runner.registerAgent(agent);
      const store = getTraceStore();

      const { runId } = await drain(runner, agent, "Name a primary color.");
      expect(runId).not.toBeNull();
      const parent = await store.get(runId as string);
      const step = parent?.steps[0];
      if (!step) throw new Error("streamed run has no steps");
      const forked = await runner.fork(runId as string, step.stepId, {
        override: { replace_last_user: "Name a primary color other than red." },
        label: "fork a streamed run",
      });
      const child = await store.get(forked.runId);
      expect(child?.parentRunId).toBe(runId);
      expect(forked.content).toBeTruthy();

      await store.delete(runId as string);
      await store.delete(forked.runId);
    }),
  );
});
