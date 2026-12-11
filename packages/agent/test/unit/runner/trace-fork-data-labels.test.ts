// Ported from tests/unit/agent/trace/test_trace_fork_data_labels.py @ continuum 2.1.0 (fa2f7de)
// Fork preserves data-label taint: DecisionStep round-trips its labels (old traces default to
// none), the recorder stores them sorted, and runner.fork seeds the resumed context with them.
import { compareCodePoints } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import {
  DecisionStep,
  DecisionTrace,
  getTraceStore,
  SCHEMA_VERSION,
  StepKind,
  TraceRecorder,
} from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentResponse, BaseAgent, ResponseStatus } from "../../../src/index.js";
import { makeRunner, runs } from "./runner-fakes.js";

const labels = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), {
  minLength: 1,
  maxLength: 5,
});

afterEach(() => getTraceStore.cacheClear());

describe("TestDecisionStepDataLabels", () => {
  it("test_round_trips", () => {
    fc.assert(
      fc.property(labels, (ls) => {
        const step = new DecisionStep({
          stepId: "s1",
          kind: StepKind.LLM_CALL,
          agentName: "a",
          dataLabels: ls,
        });
        expect(DecisionStep.fromDict(step.toDict()).dataLabels).toEqual(ls);
      }),
      runs,
    );
  });

  it("test_old_trace_without_field_defaults_empty", () => {
    // A trace serialized before this field existed has no "data_labels" key.
    const legacy = { step_id: "s1", kind: "llm_call", agent_name: "a" };
    expect(DecisionStep.fromDict(legacy).dataLabels).toEqual([]);
  });

  it("test_schema_version_bumped", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
  });
});

describe("TestRecorderRecordsLabels", () => {
  it("test_record_llm_call_stores_sorted_labels", () => {
    fc.assert(
      fc.property(labels, (ls) => {
        const rec = new TraceRecorder("run-1", "agent-a", "q", { checkpoint: true });
        rec.recordLlmCall("agent-a", 1, { output: "hi", dataLabels: new Set(ls) });
        expect(rec.trace.steps.at(-1)?.dataLabels).toEqual([...ls].sort(compareCodePoints));
      }),
      runs,
    );
  });
});

describe("TestForkSeedsLabels", () => {
  it("test_fork_seeds_context_data_labels_from_step", async () => {
    overrideSettings({ decisionTraceStore: "memory", decisionTraceEnabled: true });
    getTraceStore.cacheClear();
    const store = getTraceStore();
    await fc.assert(
      fc.asyncProperty(labels, async (ls) => {
        // Parent run: an LLM-call step (the fork resume point) carrying the taint.
        const parent = new DecisionTrace({ runId: "p1", rootAgent: "a" });
        parent.steps.push(
          new DecisionStep({
            stepId: "s1",
            kind: StepKind.LLM_CALL,
            agentName: "a",
            messagesSnapshot: [{ role: "user", content: "hi" }],
            dataLabels: ls,
          }),
        );
        await store.save(parent);
        const runner = makeRunner();
        let captured: Set<string> | null = null;
        vi.spyOn(runner._executor, "executeLoop").mockImplementation(async (agent, _m, context) => {
          captured = new Set(context.dataLabels);
          return new AgentResponse({
            content: "ok",
            agentName: agent.name,
            status: ResponseStatus.SUCCESS,
          });
        });
        await runner.fork("p1", "s1", { agent: new BaseAgent({ name: "a", instructions: "t" }) });
        // The resumed run started with the forked step's taint, not empty.
        expect(captured).toEqual(new Set(ls));
      }),
      runs,
    );
  });
});
