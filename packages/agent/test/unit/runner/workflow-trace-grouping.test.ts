// Ported from tests/unit/agent/test_workflow_trace_grouping.py @ continuum 2.1.0 (fa2f7de)
// Per-request trace grouping for workflow agents: the workflow wrapper starts the parent trace
// before dispatch and ends it after (owning it), reports failures against it, and a nested run
// that reused a parent trace never tears it down.
import {
  clearTraceContext,
  getCurrentTraceId,
  setTraceContext,
  TracingManager,
} from "@shyftlabs/continuum-observability";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RunLifecycle } from "../../../src/execution/run-lifecycle.js";
import { AgentResponse, BaseAgent, ResponseStatus, RunContext } from "../../../src/index.js";
import { cleanId, makeRunner, runs, words, workflowAgent } from "./runner-fakes.js";

function mockLifecycle(owns = true) {
  return {
    startTrace: vi.fn(async (..._a: unknown[]) => owns),
    endTrace: vi.fn(async (..._a: unknown[]) => undefined),
    reportError: vi.fn(async (..._a: unknown[]) => undefined),
  };
}

const agent = () => new BaseAgent({ name: "a", instructions: "t" });
const ctx = () => new RunContext({ runId: "r1" });
const ok = () =>
  new AgentResponse({ content: "ok", agentName: "a", status: ResponseStatus.SUCCESS });

describe("TestWorkflowWrapperTraceLifecycle", () => {
  it("test_success_starts_and_ends_parent_trace", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const runner = makeRunner();
        const lc = mockLifecycle(true);
        runner._lifecycle = lc as never;
        const wf = workflowAgent("planner");
        const resp = await runner.run(wf, text);
        expect(resp.status).toBe(ResponseStatus.SUCCESS);
        expect(wf.executeCalls.map((c) => c.input)).toEqual([text]);
        // Parent trace created before dispatch, ended after: owned by the wrapper.
        expect(lc.startTrace).toHaveBeenCalledOnce();
        expect(lc.endTrace).toHaveBeenCalledOnce();
        expect(lc.endTrace.mock.calls[0]?.[3]).toBe(true);
        expect(lc.reportError).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_start_precedes_dispatch", async () => {
    const runner = makeRunner();
    const order: string[] = [];
    const lc = mockLifecycle(true);
    lc.startTrace.mockImplementation(async () => {
      order.push("start");
      return true;
    });
    lc.endTrace.mockImplementation(async () => {
      order.push("end");
    });
    runner._lifecycle = lc as never;
    const wf = workflowAgent("planner");
    wf.execute = vi.fn(async () => {
      order.push("execute");
      return ok();
    });
    await runner.run(wf, "x");
    expect(order).toEqual(["start", "execute", "end"]); // trace opened BEFORE the steps run
  });

  it("test_failing_step_is_reported_against_parent_trace", async () => {
    const runner = makeRunner();
    const lc = mockLifecycle(true);
    runner._lifecycle = lc as never;
    const wf = workflowAgent("drafter", true);
    await expect(runner.run(wf, "will fail")).rejects.toThrow();
    // Routed through report_error (attached to the request trace), not left to escape untraced.
    expect(lc.reportError).toHaveBeenCalledOnce();
    expect(lc.reportError.mock.calls[0]?.[4]).toBe(true);
    expect(lc.endTrace).not.toHaveBeenCalled();
  });

  it("test_nested_workflow_does_not_own_trace", async () => {
    // A workflow reusing an outer trace passes ownsTrace=false downstream.
    const runner = makeRunner();
    const lc = mockLifecycle(false);
    runner._lifecycle = lc as never;
    await runner.run(workflowAgent("inner"), "nested");
    expect(lc.endTrace.mock.calls[0]?.[3]).toBe(false);
  });
});

describe("TestStartTraceOwnership", () => {
  it("test_reuses_existing_trace_and_reports_not_owned", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (parentId) => {
        clearTraceContext();
        setTraceContext({ trace_id: parentId });
        try {
          const c = ctx();
          const owns = await new RunLifecycle().startTrace(agent(), c, null, "hi");
          expect(owns).toBe(false); // reused the parent: must not own or tear it down
          expect(c.traceId).toBe(parentId);
        } finally {
          clearTraceContext();
        }
      }),
      runs,
    );
  });

  it("test_creates_and_owns_trace_when_none_exists", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (newId) => {
        clearTraceContext();
        const spy = vi
          .spyOn(TracingManager.prototype, "createTrace")
          .mockReturnValue({ id: newId, langfuseTrace: {} } as never);
        try {
          const c = ctx();
          const owns = await new RunLifecycle().startTrace(agent(), c, null, "hi");
          expect(owns).toBe(true); // created the trace -> owns it
          expect(c.traceId).toBe(newId);
        } finally {
          spy.mockRestore();
          clearTraceContext();
        }
      }),
      runs,
    );
  });

  it("test_does_not_own_when_no_trace_gets_created", async () => {
    clearTraceContext();
    // Provider disabled or not sampled.
    const spy = vi.spyOn(TracingManager.prototype, "createTrace").mockReturnValue(null);
    try {
      expect(await new RunLifecycle().startTrace(agent(), ctx(), null, "hi")).toBe(false);
    } finally {
      spy.mockRestore();
      clearTraceContext();
    }
  });
});

describe("TestTeardownOwnership", () => {
  it("test_non_owner_end_trace_preserves_parent_trace", async () => {
    clearTraceContext();
    setTraceContext({ trace_id: "parent-trace" });
    try {
      const c = ctx();
      const update = vi.fn();
      c.langfuseTrace = { update };
      await new RunLifecycle().endTrace(agent(), c, ok(), false);
      // The shared parent trace stays active for the next step, and is not finalized.
      expect(getCurrentTraceId()).toBe("parent-trace");
      expect(update).not.toHaveBeenCalled();
    } finally {
      clearTraceContext();
    }
  });

  it("test_owner_end_trace_finalizes_trace", async () => {
    clearTraceContext();
    setTraceContext({ trace_id: "my-trace" });
    try {
      const c = ctx();
      const update = vi.fn();
      c.langfuseTrace = { update };
      await new RunLifecycle().endTrace(agent(), c, ok(), true);
      // The owner writes the final output/metadata onto its trace.
      expect(update).toHaveBeenCalledOnce();
    } finally {
      clearTraceContext();
    }
  });

  it("test_non_owner_report_error_preserves_parent_trace", async () => {
    clearTraceContext();
    setTraceContext({ trace_id: "parent-trace" });
    try {
      await new RunLifecycle().reportError(agent(), ctx(), new Error("step failed"), null, false);
      expect(getCurrentTraceId()).toBe("parent-trace");
    } finally {
      clearTraceContext();
    }
  });
});
