// Ported from tests/unit/temporal/test_tool_approval_adapter.py @ continuum 2.1.0 (fa2f7de)
// The handler that reaches a Temporal reviewer from inside a tool call (F7): it signals the workflow
// to register the request, then polls a query until someone answers. Tool names, arguments, labels
// and reviewers are generated.
import { requestApproval, ToolApprovalRequest } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  approvalAdapterInternals as internals,
  TemporalConnectionError,
  temporalApprovalHandler,
  temporalToolApproval,
} from "../../src/index.js";

const name = fc.stringMatching(/^[a-z][a-z0-9_]{0,20}$/);
const one = <T>(arb: fc.Arbitrary<T>): T => fc.sample(arb, 1)[0] as T;

function request(tool = one(name), args?: Record<string, unknown>): ToolApprovalRequest {
  return new ToolApprovalRequest({
    toolName: tool,
    arguments:
      args ?? one(fc.dictionary(name, fc.oneof(fc.string(), fc.integer()), { minKeys: 1 })),
    agentName: "clinic",
    runId: "r1",
    dataLabels: new Set(one(fc.array(name, { maxLength: 4 }))),
  });
}

function fakeHandle(decisions: unknown[] = []) {
  const query = vi.fn();
  for (const d of decisions) query.mockResolvedValueOnce(d);
  return { signal: vi.fn().mockResolvedValue(undefined), query };
}

function wired(decisions: unknown[], approvers: string[] = []) {
  const handle = fakeHandle(decisions);
  const handler = temporalApprovalHandler(handle, {
    approvers,
    pollInterval: 0.001,
    heartbeat: () => {},
  });
  return { handler, handle };
}

const payload = (handle: ReturnType<typeof fakeHandle>, call = 0): Record<string, unknown> =>
  handle.signal.mock.calls[call]?.[1] as Record<string, unknown>;

describe("TestAsking", () => {
  it("test_the_request_is_signalled_to_the_workflow", async () => {
    const { handler, handle } = wired([{ status: "approved", decided_by: "alice" }]);
    const req = request();
    await handler(req);
    expect(handle.signal).toHaveBeenCalledTimes(1);
    const [signalName, body] = handle.signal.mock.calls[0] as [string, Record<string, unknown>];
    expect(signalName).toBe("request_tool_approval");
    expect(body.description).toBe(req.toolName);
    // Key order is part of the payload (a Python dict).
    expect(Object.keys(body)).toEqual([
      "request_id",
      "description",
      "context",
      "approvers",
      "data_labels",
    ]);
    expect(body.request_id).toMatch(/^tool-[0-9a-f]{12}$/);
    expect(body.data_labels).toEqual([...req.dataLabels].sort());
  });

  it("test_the_arguments_travel_to_the_reviewer", async () => {
    const amount = one(fc.integer({ min: 1_000_000, max: 2 ** 40 }));
    const { handler, handle } = wired([{ status: "approved", decided_by: "a" }]);
    await handler(request("transfer_funds", { amount }));
    expect(payload(handle).context).toContain(String(amount));
    expect(payload(handle).context).toBe(`{"amount": ${amount}}`);
  });

  it("test_an_approval_lets_the_call_through", async () => {
    const reviewer = one(name);
    const { handler } = wired([{ status: "approved", decided_by: reviewer }]);
    const decision = await handler(request());
    expect(decision.approved).toBe(true);
    expect(decision.reviewer).toBe(reviewer);
  });

  it("test_a_rejection_is_a_refusal", async () => {
    const why = one(fc.string({ minLength: 1 }));
    const { handler } = wired([{ status: "rejected", decided_by: "bob", reason: why }]);
    const decision = await handler(request());
    expect(decision.approved).toBe(false);
    expect(decision.deferred).toBe(false);
    expect(decision.reason ?? "").toContain(why);
  });

  it("test_it_polls_until_answered", async () => {
    const waits = one(fc.integer({ min: 0, max: 5 }));
    const pending = Array.from({ length: waits }, () => ({ status: "pending" }));
    const { handler, handle } = wired([...pending, { status: "approved", decided_by: "alice" }]);
    const decision = await handler(request());
    expect(decision.approved).toBe(true);
    expect(handle.query).toHaveBeenCalledTimes(waits + 1);
  });

  it("test_the_activity_is_kept_alive_while_waiting", async () => {
    const beats: string[] = [];
    const handle = fakeHandle([{ status: "pending" }, { status: "approved", decided_by: "a" }]);
    const req = request();
    await temporalApprovalHandler(handle, { pollInterval: 0.001, heartbeat: (m) => beats.push(m) })(
      req,
    );
    expect(beats, "the activity was never heartbeated while waiting").toEqual([
      `awaiting approval for ${req.toolName}`,
      `awaiting approval for ${req.toolName}`,
    ]);
  });
});

describe("TestDegradingHonestly", () => {
  it("test_an_unreachable_workflow_defers_rather_than_denying", async () => {
    const msg = one(fc.string({ minLength: 1 }));
    const handle = fakeHandle();
    handle.signal.mockRejectedValue(new Error(msg));
    const handler = temporalApprovalHandler(handle, { pollInterval: 0.001, heartbeat: () => {} });
    const decision = await handler(request());
    expect(decision.approved).toBe(false);
    expect(decision.deferred).toBe(true);
    expect(decision.reason).toBe(`The approval workflow could not be reached (${msg}).`);
  });

  it("test_a_query_failure_mid_wait_defers", async () => {
    const handle = fakeHandle();
    handle.query.mockRejectedValue(new Error("lost the server"));
    const handler = temporalApprovalHandler(handle, { pollInterval: 0.001, heartbeat: () => {} });
    const decision = await handler(request());
    expect(decision.deferred).toBe(true);
    expect(decision.reason).toBe("Lost contact with the approval workflow (lost the server).");
  });

  it("test_an_unknown_status_is_never_read_as_approval", async () => {
    const handle = fakeHandle();
    handle.query.mockResolvedValue({ status: "unknown" });
    const handler = temporalApprovalHandler(handle, { pollInterval: 0.001, heartbeat: () => {} });
    const decision = await handler(request());
    expect(decision.approved).toBe(false);
    expect(decision.deferred).toBe(true);
    expect(decision.reason).toBe("The approval request did not reach a reviewer.");
  });

  it("test_the_sdk_timeout_still_bounds_the_wait", async () => {
    const handle = fakeHandle();
    handle.query.mockResolvedValue({ status: "pending" });
    const handler = temporalApprovalHandler(handle, { pollInterval: 0.001, heartbeat: () => {} });
    const decision = await requestApproval(request(), handler, 0.05);
    expect(decision.approved).toBe(false);
    expect((decision.reason ?? "").toLowerCase()).toContain("timed out");
    // The abort reaches the poll loop: it rejects instead of polling a workflow nobody waits on.
    const controller = new AbortController();
    const reason = new Error("approval_timeout fired");
    setTimeout(() => controller.abort(reason), 50);
    await expect(handler(request(), controller.signal)).rejects.toBe(reason);
    const calls = handle.query.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(handle.query.mock.calls.length).toBe(calls);
  });
});

describe("TestApprovers", () => {
  it("test_the_allow_list_is_sent_with_the_request", async () => {
    const approvers = one(fc.uniqueArray(name, { minLength: 1, maxLength: 5 }));
    const { handler, handle } = wired([{ status: "approved", decided_by: "alice" }], approvers);
    await handler(request());
    expect(payload(handle).approvers).toEqual(approvers);
  });

  it("test_each_call_gets_its_own_request_id", async () => {
    const n = one(fc.integer({ min: 2, max: 8 }));
    const answers = Array.from({ length: n }, () => ({ status: "approved", decided_by: "a" }));
    const { handler, handle } = wired(answers);
    for (let i = 0; i < n; i++) await handler(request());
    const ids = handle.signal.mock.calls.map((c) => (c[1] as { request_id: string }).request_id);
    expect(new Set(ids).size).toBe(n);
  });
});

describe("TestOutsideAnActivity", () => {
  it("test_building_without_a_handle_is_refused_loudly", () => {
    expect(() => temporalApprovalHandler(null)).toThrow(TypeError);
    expect(() => temporalApprovalHandler(undefined)).toThrow(/workflow handle/);
  });
});

describe("TestTheSelfResolvingHandler", () => {
  it("test_it_finds_the_workflow_it_is_running_under", async () => {
    const wfId = `wf-${one(name)}`;
    const handle = fakeHandle();
    handle.query.mockResolvedValue({ status: "approved", decided_by: "alice" });
    const client = { getWorkflowHandle: vi.fn().mockResolvedValue(handle) };
    vi.spyOn(internals, "activityWorkflowId").mockReturnValue(wfId);
    vi.spyOn(internals, "temporalClient").mockReturnValue(client);
    vi.spyOn(internals, "heartbeat").mockImplementation(() => {});

    const decision = await temporalToolApproval({ pollInterval: 0.001 })(request());
    expect(decision.approved).toBe(true);
    expect(client.getWorkflowHandle).toHaveBeenCalledTimes(1);
    expect(client.getWorkflowHandle).toHaveBeenCalledWith(wfId);
  });

  it("test_outside_an_activity_it_defers_rather_than_approving", async () => {
    // The real seam: no activity context in a unit test.
    const decision = await temporalToolApproval({ pollInterval: 0.001 })(request());
    expect(decision.approved).toBe(false);
    expect(decision.deferred).toBe(true);
    expect((decision.reason ?? "").toLowerCase()).toContain("activity");
  });

  it("test_an_unreachable_client_defers", async () => {
    vi.spyOn(internals, "activityWorkflowId").mockReturnValue("wf-42");
    vi.spyOn(internals, "temporalClient").mockImplementation(() => {
      throw new Error("no temporal client");
    });
    const decision = await temporalToolApproval({ pollInterval: 0.001 })(request());
    expect(decision.deferred).toBe(true);
    expect(decision.approved).toBe(false);
  });
});

describe("TestTheGlobalClientMustBeConnected", () => {
  it("test_an_unconnected_global_client_says_what_to_do", async () => {
    vi.spyOn(internals, "activityWorkflowId").mockReturnValue("wf-1");
    vi.spyOn(internals, "temporalClient").mockReturnValue({
      getWorkflowHandle: async () => {
        throw new TemporalConnectionError("Not connected to Temporal server");
      },
    });
    const decision = await temporalToolApproval({ pollInterval: 0.001 })(request());
    expect(decision.deferred).toBe(true);
    const reason = (decision.reason ?? "").toLowerCase();
    expect(reason, "the message must name the cause, not just the symptom").toContain("connect");
    expect(decision.reason).toContain("getTemporalClient().connect(host)");
  });
});
