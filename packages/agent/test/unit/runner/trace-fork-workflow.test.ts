// Ported from tests/unit/agent/trace/test_trace_fork_workflow.py @ continuum 2.1.0 (fa2f7de)
// runner.fork delegates to a Forkable orchestrator's resumeFrom, and refuses (with a clear error)
// to fork a step inside a return-to-parent handoff. Step ids, overrides and agents are generated.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import {
  DecisionStep,
  DecisionTrace,
  getTraceStore,
  StepKind,
  TraceRecorder,
} from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentResponse,
  isForkable,
  ResponseStatus,
  type ResumeFromOptions,
} from "../../../src/index.js";
import { agentName, makeRunner, runs, words } from "./runner-fakes.js";

/** Minimal Forkable orchestrator: structurally satisfies the protocol. */
class FakeForkable {
  name = "fake-pipeline";
  config = { maxTurns: 5 };
  calls: Array<{ fromStep: string; override: unknown }> = [];

  async resumeFrom(o: ResumeFromOptions): Promise<AgentResponse> {
    this.calls.push({ fromStep: o.fromStep, override: o.override });
    return new AgentResponse({
      content: "resumed-by-orchestrator",
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
    });
  }
}

afterEach(() => getTraceStore.cacheClear());

function memoryStore(checkpoint = false) {
  overrideSettings({
    decisionTraceStore: "memory",
    decisionTraceEnabled: true,
    ...(checkpoint ? { decisionTraceCheckpoint: true } : {}),
  });
  getTraceStore.cacheClear();
  return getTraceStore();
}

describe("test_trace_fork_workflow", () => {
  it("test_fake_orchestrator_satisfies_protocol", () => {
    expect(isForkable(new FakeForkable())).toBe(true);
  });

  it("test_fork_delegates_to_forkable", async () => {
    const store = memoryStore();
    await fc.assert(
      fc.asyncProperty(agentName, words, async (stage, system) => {
        const parent = new DecisionTrace({ runId: "wf-parent", rootAgent: "fake-pipeline" });
        parent.steps.push(
          new DecisionStep({ stepId: "s1", kind: StepKind.LLM_CALL, agentName: stage }),
        );
        await store.save(parent);
        const fake = new FakeForkable();
        const resp = await makeRunner().fork("wf-parent", "s1", {
          agent: fake as never,
          override: { system },
        });
        expect(resp.content).toBe("resumed-by-orchestrator");
        expect(fake.calls).toEqual([{ fromStep: "s1", override: { system } }]);
      }),
      runs,
    );
  });

  it("test_fork_rejects_return_to_parent_child", async () => {
    // Forking inside a return-to-parent handoff fails clearly instead of silently returning the
    // child's partial answer.
    const store = memoryStore(true);
    await fc.assert(
      fc.asyncProperty(agentName, agentName, async (root, child) => {
        fc.pre(root !== child);
        const rec = new TraceRecorder("rtp-parent", root, "", { checkpoint: true });
        rec.recordHandoff(root, child, 1, "", { returnToParent: true, agentStack: [root] });
        const spec = rec.recordLlmCall(child, 1, {
          output: "raw answer",
          decision: "final_answer",
          agentStack: [root, child],
          messagesSnapshot: [{ role: "user", content: "q" }],
        });
        await store.save(rec.buildTrace({ finalResponse: "raw answer" }));
        const err = await makeRunner()
          .fork("rtp-parent", spec)
          .catch((e: unknown) => e);
        expect((err as Error).name).toBe("ValueError");
        expect(String((err as Error).message)).toMatch(/return-to-parent/);
      }),
      runs,
    );
  });
});
