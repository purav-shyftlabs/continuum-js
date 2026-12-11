// Ported from tests/unit/agent/test_approval_system_one.py @ continuum 2.1.0 (fa2f7de)
// The System One approval handler through the real gate (ToolExecutor + requestApproval) and the
// build_approval_settings warning when its taint rule has no labels to read. The rest of the file
// is in approval-system-one.test.ts.
import { captureLogs, useCleanSystemOneState } from "@shyftlabs/continuum-test-utils";
import {
  type MCPServer,
  MCPToolArtifact,
  MCPUtil,
  ToolApprovalDeniedError,
  ToolExecutor,
  ToolExecutorConfig,
} from "@shyftlabs/continuum-tools";
import { describe, expect, it, vi } from "vitest";
import {
  buildApprovalSettings,
  type ToolApprovalHandler,
  ToolApprovalSettings,
} from "../../src/index.js";
import {
  handler,
  human,
  rawHandler,
  use,
  useApprovalContainer,
} from "./approval-system-one-fakes.js";

useCleanSystemOneState();
useApprovalContainer();

describe("TestThroughTheRealGate", () => {
  const executor = (toolName = "transfer_funds") => {
    const ex = new ToolExecutor({ config: new ToolExecutorConfig({ timeoutSeconds: 30 }) });
    const server = { name: "srv" } as unknown as MCPServer;
    ex.toolRegistry = new Map([
      [toolName, [server, { name: toolName, inputSchema: { type: "object" } }]],
    ]);
    return ex;
  };
  const settings = (h: ToolApprovalHandler) =>
    new ToolApprovalSettings({
      tools: ["transfer_*"],
      handler: h,
      timeout: 5.0,
      agentName: "banker",
    });
  const call = {
    id: "call-1",
    type: "function" as const,
    function: { name: "transfer_funds", arguments: '{"amount": 5}' },
  };
  const stubInvoke = () =>
    vi
      .spyOn(MCPUtil, "invokeMcpToolWithArtifact")
      .mockResolvedValue([
        "sent",
        new MCPToolArtifact({ toolName: "t", serverName: "srv", textContent: "sent" }),
      ]);

  it("test_a_low_risk_call_runs", async () => {
    use(0.02);
    const invoked = stubInvoke();
    await executor().executeToolCall(call, { approval: settings(handler()) });
    expect(invoked).toHaveBeenCalledTimes(1);
  });

  it("test_a_risky_call_with_no_human_does_not_run", async () => {
    use(0.8);
    const invoked = stubInvoke();
    const e = await executor()
      .executeToolCall(call, { approval: settings(handler()) })
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ToolApprovalDeniedError);
    expect(String(e)).toContain("P(risky)=0.80");
    expect(invoked).not.toHaveBeenCalled();
  });
});

describe("TestAWarningWhenTheTaintRuleHasNothingToReadFrom", () => {
  const agent = (
    name: string,
    h: ToolApprovalHandler,
    toolLabels: Record<string, unknown> = {},
    scopeLabels: Record<string, unknown> = {},
  ) => ({
    name,
    config: {
      toolApproval: new Set(["forward_email"]),
      approvalHandler: h,
      toolDataLabels: toolLabels,
    },
    memoryConfig: { scopeDataLabels: scopeLabels },
  });
  const messages = () => {
    const logs = captureLogs({ logger: "continuum.agent.approval" });
    return () => logs.records.map((r) => r.getMessage());
  };

  it("test_it_warns_once_when_no_labels_are_declared", () => {
    use(0.0);
    const read = messages();
    const a = agent("warn-once-agent", rawHandler({ autoApproveTools: ["*"] }));
    buildApprovalSettings(a);
    buildApprovalSettings(a);
    expect(
      read().filter((m) => m.includes("warn-once-agent") && m.includes("data label")),
    ).toHaveLength(1);
  });

  it("test_declared_tool_labels_silence_it", () => {
    use(0.0);
    const read = messages();
    buildApprovalSettings(
      agent("labelled-agent", rawHandler({ autoApproveTools: ["*"] }), {
        read_email: new Set(["untrusted"]),
      }),
    );
    expect(read().filter((m) => m.includes("labelled-agent"))).toEqual([]);
  });

  it("test_a_disabled_rule_does_not_warn", () => {
    use(0.0);
    const read = messages();
    buildApprovalSettings(
      agent("rule-off-agent", rawHandler({ autoApproveTools: ["*"], noAutoApproveWithLabels: [] })),
    );
    expect(read().filter((m) => m.includes("rule-off-agent"))).toEqual([]);
  });

  it("test_a_plain_human_handler_does_not_warn", () => {
    const read = messages();
    buildApprovalSettings(agent("human-agent", human()));
    expect(read().filter((m) => m.includes("human-agent"))).toEqual([]);
  });
});
