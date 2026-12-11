// TS-only (spec 07 WP6): HumanInLoopManager builds Python-shaped ApprovalDecision payloads and
// sends them on submit_approval; escalate calls the escalation handler for a matching pending
// request and otherwise warns with the Python message.
import { getLogger, Handler, type LogRecord, pyRepr } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalNotificationConfig,
  type ApprovalRequest,
  HumanInLoopManager,
  type TemporalClient,
} from "../../src/index.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?\+00:00$/;
const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/);

function manager(pending: Record<string, unknown>[] = [], config?: ApprovalNotificationConfig) {
  const handle = {
    signal: vi.fn(async (..._a: unknown[]) => {}),
    query: vi.fn(async (..._a: unknown[]) => pending),
  };
  const client = { getWorkflowHandle: vi.fn(async () => handle) } as unknown as TemporalClient;
  return { hitl: new HumanInLoopManager(client, config), handle, client };
}

const sent = (handle: { signal: ReturnType<typeof vi.fn> }): Record<string, unknown> => {
  const [def, payload] = handle.signal.mock.calls[0] as [{ name: string }, Record<string, unknown>];
  expect(def.name).toBe("submit_approval");
  return payload;
};

class Collect extends Handler {
  records: LogRecord[] = [];
  emit(r: LogRecord): void {
    this.records.push(r);
  }
}
const collector = new Collect();
getLogger("continuum.temporal.human_in_loop").addHandler(collector);
afterEach(() => {
  collector.records = [];
});

const pendingRequest = (request_id: string): Record<string, unknown> => ({
  request_id,
  workflow_id: "wf",
  step_index: 0,
  description: "ok?",
  context: null,
  approvers: [],
  timeout: 86400,
  created_at: "2026-01-01T00:00:00+00:00",
});

describe("HumanInLoopManager", () => {
  it.each(["approve", "reject"] as const)("%s sends a decision with reason || null", async (m) => {
    await fc.assert(
      fc.asyncProperty(name, name, name, fc.string(), async (wf, id, by, reason) => {
        const { hitl, handle, client } = manager();
        await hitl[m](wf, id, by, reason);
        expect(client.getWorkflowHandle).toHaveBeenCalledWith(wf);
        const d = sent(handle);
        expect(Object.keys(d)).toEqual([
          "request_id",
          "decision",
          "decided_by",
          "reason",
          "decided_at",
        ]);
        expect(d).toMatchObject({
          request_id: id,
          decision: m === "approve" ? "approved" : "rejected",
          decided_by: by,
          reason: reason || null,
        });
        expect(d.decided_at).toMatch(ISO);
      }),
      { numRuns: 20 },
    );
  });

  it("queries pending approvals and status by the Python query names", async () => {
    const { hitl, handle } = manager([pendingRequest("r")]);
    expect(await hitl.getPendingApprovals("wf")).toEqual([pendingRequest("r")]);
    await hitl.getWorkflowStatus("wf");
    expect(handle.query.mock.calls.map((c) => (c[0] as { name: string }).name)).toEqual([
      "get_pending_approvals",
      "get_status",
    ]);
  });

  it("escalate without a handler only submits the escalated decision", async () => {
    const { hitl, handle } = manager();
    await hitl.escalate("wf", "r1", "boss");
    expect(handle.query).not.toHaveBeenCalled();
    expect(sent(handle)).toMatchObject({
      request_id: "r1",
      decision: "escalated",
      decided_by: "boss",
      reason: "Escalated to boss",
    });
  });

  it("escalate with a handler calls it with the matching pending request", async () => {
    const seen: ApprovalRequest[] = [];
    const config = new ApprovalNotificationConfig({
      escalationHandler: async (r) => {
        seen.push(r);
      },
    });
    const { hitl, handle } = manager([pendingRequest("a"), pendingRequest("r1")], config);
    await hitl.escalate("wf", "r1", "boss");
    expect(seen.map((r) => r.request_id)).toEqual(["r1"]);
    expect(sent(handle).decision).toBe("escalated");
    expect(collector.records).toEqual([]);
  });

  it("escalate with a handler warns when the request is not pending, then still submits", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(name, { maxLength: 4 }), name, async (ids, missing) => {
        fc.pre(!ids.includes(missing));
        collector.records = [];
        const handler = vi.fn(async () => {});
        const { hitl, handle } = manager(
          ids.map(pendingRequest),
          new ApprovalNotificationConfig({ escalationHandler: handler }),
        );
        await hitl.escalate("wf-1", missing, "boss");
        expect(handler).not.toHaveBeenCalled();
        expect(collector.records.map((r) => r.getMessage())).toEqual([
          `Escalation: request_id '${missing}' not found in pending approvals for workflow 'wf-1'. Available request_ids: ${pyRepr(ids)}`,
        ]);
        expect(handle.signal).toHaveBeenCalledTimes(1);
      }),
      { numRuns: 20 },
    );
  });

  it("escalating a tool approval (no step_index) fails validation, as in Python", async () => {
    const config = new ApprovalNotificationConfig({ escalationHandler: async () => {} });
    const { hitl, handle } = manager([{ request_id: "tool-1", description: "t" }], config);
    await expect(hitl.escalate("wf", "tool-1", "boss")).rejects.toThrow();
    expect(handle.signal).not.toHaveBeenCalled();
  });

  it("ApprovalNotificationConfig has the Python defaults", () => {
    expect({ ...new ApprovalNotificationConfig() }).toEqual({
      handler: null,
      webhookUrl: null,
      timeoutSeconds: 86400,
      escalationTimeout: 7200,
      escalationHandler: null,
      autoApproveConditions: [],
    });
  });
});
