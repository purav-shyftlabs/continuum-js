// Ported from tests/unit/agent/trace/test_trace_finalizer.py @ continuum 2.1.0 (fa2f7de)
// RunFinalizer builds, persists and (per DECISION_TRACE_DETAIL) attaches the decision trace; a
// suppressed sub-agent skips it and a store failure is swallowed. Outputs and token counts are
// generated.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { getTraceStore, type InMemoryTraceStore, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunFinalizer } from "../../../../src/execution/run-finalizer.js";
import { AgentResponse, ResponseStatus, RunContext } from "../../../../src/index.js";
import { runs, words } from "../fakes.js";

const finalizer = () =>
  new RunFinalizer({ sessionService: {}, contextService: {}, lifecycle: {} } as never);

function contextWithRecorder(output = "hi there", totalTokens = 12): RunContext {
  const ctx = new RunContext({ runId: "run_z" });
  const rec = new TraceRecorder("run_z", "a", "hello?");
  rec.recordLlmCall("a", 1, { output, totalTokens });
  ctx.recorder = rec;
  return ctx;
}

function useStore(detail: "full" | "off"): InMemoryTraceStore {
  overrideSettings({ decisionTraceStore: "memory", decisionTraceDetail: detail });
  getTraceStore.cacheClear();
  return getTraceStore() as InMemoryTraceStore;
}

beforeEach(() => getTraceStore.cacheClear());

describe("test_trace_finalizer", () => {
  it("test_persists_and_attaches_full", async () => {
    await fc.assert(
      fc.asyncProperty(words, fc.nat({ max: 100_000 }), async (output, tokens) => {
        const store = useStore("full");
        const ctx = contextWithRecorder(output, tokens);
        const resp = new AgentResponse({ content: output, status: ResponseStatus.SUCCESS });
        await finalizer()._finalizeDecisionTrace(ctx, resp);
        expect(resp.decisionTrace?.run_id).toBe("run_z");
        expect(resp.decisionTrace?.final_response).toBe(output);
        expect(
          (resp.decisionTrace?.metrics as Record<string, unknown> | undefined)?.total_tokens,
        ).toBe(tokens);
        expect((await store.get("run_z"))?.finalResponse).toBe(output);
      }),
      runs,
    );
  });

  it("test_off_detail_persists_but_attaches_nothing", async () => {
    const store = useStore("off");
    const resp = new AgentResponse({ content: "hi there", status: ResponseStatus.SUCCESS });
    await finalizer()._finalizeDecisionTrace(contextWithRecorder(), resp);
    expect(resp.decisionTrace).toBeNull();
    expect(await store.get("run_z")).not.toBeNull();
  });

  it("test_no_recorder_does_nothing", async () => {
    useStore("full");
    const resp = new AgentResponse({ content: "x", status: ResponseStatus.SUCCESS });
    await finalizer()._finalizeDecisionTrace(new RunContext({ runId: "run_none" }), resp);
    expect(resp.decisionTrace).toBeNull();
  });

  it("test_suppressed_subagent_skips", async () => {
    const store = useStore("full");
    const ctx = contextWithRecorder();
    ctx.suppressSessionLog = true;
    const resp = new AgentResponse({ content: "hi", status: ResponseStatus.SUCCESS });
    await finalizer()._finalizeDecisionTrace(ctx, resp);
    expect(resp.decisionTrace).toBeNull();
    expect(await store.get("run_z")).toBeNull();
  });

  it("test_store_failure_is_swallowed", async () => {
    const store = useStore("full");
    vi.spyOn(store, "save").mockRejectedValue(new Error("down"));
    const resp = new AgentResponse({ content: "hi", status: ResponseStatus.SUCCESS });
    await expect(
      finalizer()._finalizeDecisionTrace(contextWithRecorder(), resp),
    ).resolves.toBeUndefined();
  });
});
