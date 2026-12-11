// Ported from tests/unit/tools/test_tool_approval_gate.py @ continuum 2.1.0 (fa2f7de)
// The approval types are the executor's 01-WP1/01-WP2 stubs (tool-executor-approval.ts).
import type { ToolCall } from "@shyftlabs/continuum-llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCPToolArtifact,
  MCPUtil,
  ToolApprovalDecision,
  ToolApprovalDeniedError,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
  ToolApprovalSettings,
  ToolExecutor,
  ToolExecutorConfig,
} from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";

afterEach(() => vi.restoreAllMocks());

/** A ToolExecutor with one registered tool (Python bypasses __init__; this sets the registry). */
function executor(toolName = "send_referral_email", timeoutSeconds = 30): ToolExecutor {
  const ex = new ToolExecutor({ config: new ToolExecutorConfig({ timeoutSeconds }) });
  const tool = { name: toolName, inputSchema: { type: "object", properties: {} } };
  ex.toolRegistry = new Map([[toolName, [fakeServer("srv"), tool]]]);
  return ex;
}

const settings = (
  declared: string[] = [],
  handler: ToolApprovalHandler | null = null,
  timeout = 30.0,
) => new ToolApprovalSettings({ tools: declared, handler, timeout, agentName: "clinic" });

const call = (name = "send_referral_email", args = '{"to": "dr@example.com"}'): ToolCall => ({
  id: "call-1",
  type: "function",
  function: { name, arguments: args },
});

/** Replaces the MCP invocation (Python monkeypatches MCPUtil.invoke_mcp_tool_with_artifact). */
const stubInvoke = (text = "sent") =>
  vi
    .spyOn(MCPUtil, "invokeMcpToolWithArtifact")
    .mockResolvedValue([
      text,
      new MCPToolArtifact({ toolName: "t", serverName: "srv", textContent: text }),
    ]);

describe("TestTheGateFires", () => {
  it("test_a_declared_tool_is_approved_before_running", async () => {
    const asked: ToolApprovalRequest[] = [];
    const handler: ToolApprovalHandler = async (req) => {
      asked.push(req);
      return new ToolApprovalDecision({ approved: true, reviewer: "alice" });
    };
    const invoked = stubInvoke();
    await executor().executeToolCall(call(), {
      approval: settings(["send_referral_email"], handler),
    });
    expect(asked.length).toBeGreaterThan(0);
    expect(invoked).toHaveBeenCalledTimes(1);
  });

  it("test_the_handler_receives_the_arguments", async () => {
    const seen: ToolApprovalRequest[] = [];
    const handler: ToolApprovalHandler = async (req) => {
      seen.push(req);
      return new ToolApprovalDecision({ approved: true });
    };
    stubInvoke("ok");
    await executor("transfer_funds").executeToolCall(
      call("transfer_funds", '{"amount": 5000000}'),
      {
        dataLabels: new Set(["external"]),
        approval: settings(["*"], handler),
      },
    );
    expect(seen[0]?.arguments).toEqual({ amount: 5000000 });
    expect(seen[0]?.dataLabels).toEqual(new Set(["external"]));
    expect(seen[0]?.toolName).toBe("transfer_funds");
  });

  it("test_an_undeclared_tool_is_not_gated", async () => {
    const handler: ToolApprovalHandler = async () => {
      throw new Error("an undeclared tool was sent for approval");
    };
    const invoked = stubInvoke("hours are 9-5");
    await executor("clinic_info").executeToolCall(call("clinic_info", "{}"), {
      approval: settings(["send_referral_email"], handler),
    });
    expect(invoked).toHaveBeenCalledTimes(1);
  });

  it("test_nothing_declared_means_no_gate", async () => {
    const invoked = stubInvoke();
    await executor().executeToolCall(call(), { approval: settings() });
    expect(invoked).toHaveBeenCalledTimes(1);
  });
});

describe("TestDenial", () => {
  it("test_a_refused_call_never_runs", async () => {
    const refuse: ToolApprovalHandler = async () =>
      new ToolApprovalDecision({ approved: false, reviewer: "bob", reason: "wrong recipient" });
    const invoked = stubInvoke();
    const e = await executor()
      .executeToolCall(call(), { approval: settings(["send_referral_email"], refuse) })
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ToolApprovalDeniedError);
    expect(invoked).not.toHaveBeenCalled();
    expect(String(e)).toContain("wrong recipient");
  });

  it("test_a_declared_tool_with_no_handler_is_refused", async () => {
    const invoked = stubInvoke();
    await expect(
      executor().executeToolCall(call(), { approval: settings(["send_referral_email"], null) }),
    ).rejects.toBeInstanceOf(ToolApprovalDeniedError);
    expect(invoked).not.toHaveBeenCalled();
  });

  it("test_a_timeout_refuses", async () => {
    const never: ToolApprovalHandler = () => new Promise(() => {});
    const invoked = stubInvoke();
    await expect(
      executor().executeToolCall(call(), {
        approval: settings(["send_referral_email"], never, 0.05),
      }),
    ).rejects.toBeInstanceOf(ToolApprovalDeniedError);
    expect(invoked).not.toHaveBeenCalled();
  });
});

describe("TestWhatTheModelIsTold", () => {
  it("test_a_refusal_becomes_a_tool_result_not_a_crash", () => {
    const err = new ToolApprovalDeniedError({
      toolName: "send_referral_email",
      reviewer: "bob",
      reason: "wrong recipient",
    });
    const messages = new ToolExecutor().processToolResults([err], [call()]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain("APPROVAL DENIED");
    expect(messages[0]?.content).toContain("wrong recipient");
  });

  it("test_the_reason_is_relayed_when_there_is_one", () => {
    const err = new ToolApprovalDeniedError({ toolName: "t", reviewer: null, reason: null });
    const messages = new ToolExecutor().processToolResults([err], [call("t")]);
    expect(messages[0]?.content).toContain("APPROVAL DENIED");
  });
});

describe("TestTheTimeoutBoundary", () => {
  it("test_approval_time_is_not_charged_to_the_tool_timeout", async () => {
    const slowReviewer: ToolApprovalHandler = async () => {
      await new Promise((r) => setTimeout(r, 150));
      return new ToolApprovalDecision({ approved: true });
    };
    const invoked = stubInvoke();
    // Tool timeout 0.10 s, shorter than the approval.
    await executor("send_referral_email", 0.1).executeToolCall(call(), {
      approval: settings(["send_referral_email"], slowReviewer, 5),
    });
    expect(invoked).toHaveBeenCalledTimes(1);
  });
});

describe("TestDeferralAtTheGate", () => {
  it("test_a_deferred_call_does_not_run", async () => {
    const defer: ToolApprovalHandler = async () =>
      new ToolApprovalDecision({
        approved: false,
        deferred: true,
        reason: "sent to the on-call clinician",
      });
    const invoked = stubInvoke();
    const e = await executor()
      .executeToolCall(call(), { approval: settings(["send_referral_email"], defer) })
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ToolApprovalDeniedError);
    expect(invoked).not.toHaveBeenCalled();
    expect((e as ToolApprovalDeniedError).context.deferred).toBe(true);
  });

  it("test_the_model_is_told_pending_not_denied", () => {
    const err = new ToolApprovalDeniedError({
      toolName: "send_referral_email",
      reason: "sent to the on-call clinician",
      deferred: true,
    });
    const content = new ToolExecutor().processToolResults([err], [call()])[0]?.content ?? "";
    expect(content).toContain("APPROVAL PENDING");
    expect(content).not.toContain("APPROVAL DENIED");
    expect(content).toContain("sent to the on-call clinician");
  });

  it("test_a_plain_refusal_still_says_denied", () => {
    const err = new ToolApprovalDeniedError({ toolName: "t", reviewer: "bob", reason: "no" });
    const content = new ToolExecutor().processToolResults([err], [call("t")])[0]?.content ?? "";
    expect(content).toContain("APPROVAL DENIED");
    expect(content).not.toContain("PENDING");
  });
});
