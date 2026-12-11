// Ported from tests/unit/agent/test_tool_approval_wiring.py @ continuum 2.1.0 (fa2f7de)
// The approval gate is reachable from the ordinary run path (F7): buildApprovalSettings reads the
// agent config, and BOTH ToolService call sites (agent executor, global fallback) pass the settings
// and the run's data labels down, policy store or not. TestTheTemporalRouteIsNowAvailable is in
// packages/temporal (07-WP5/07-WP6). Tool names, timeouts, agent names and labels are generated.
import { readFileSync } from "node:fs";
import {
  type MCPServer,
  MCPToolArtifact,
  MCPUtil,
  ToolExecutor,
  ToolExecutorConfig,
} from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  type BaseAgent,
  buildApprovalSettings,
  RunContext,
  ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
  ToolService,
} from "../../src/index.js";
import { agentWith, fakeExecutor, ident, label, runs, toolCall } from "./services-fakes.js";

const handler: ToolApprovalHandler = async () => new ToolApprovalDecision({ approved: true });

function approvalAgent(
  tools: string[],
  h: ToolApprovalHandler | null = handler,
  timeout = 30.0,
  name = "clinic",
) {
  return agentWith(
    { toolApproval: tools, approvalHandler: h, approvalTimeout: timeout },
    null,
    {},
    name,
  );
}

/**
 * Drive ToolService far enough to capture what reaches executeToolCalls. The fake returns no
 * results, so with an agent executor BOTH sites run (the agent's, then the global fallback).
 */
async function runToolService(tool: string, labels: string[] = [], agentExecutor = true) {
  const executor = fakeExecutor([]);
  executor.executeToolCalls.mockResolvedValue([]);
  const agent = approvalAgent([tool]);
  agent.toolExecutor = (agentExecutor ? executor : null) as unknown as BaseAgent["toolExecutor"];
  const context = new RunContext({ runId: "r1", traceId: "t1", dataLabels: new Set(labels) });
  await new ToolService({ toolExecutor: executor }).executeToolCall(
    agent,
    toolCall(tool, "c1"),
    context,
  );
  return executor.executeToolCalls.mock.calls.map((c) => c[1] as Record<string, unknown>);
}

const approvalTools = (o: Record<string, unknown>) => [
  ...(o.approval as { tools: Set<string> }).tools,
];

describe("TestSettingsAreBuiltFromConfig", () => {
  it("test_a_configured_agent_produces_settings", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(ident, { minLength: 1, maxLength: 4 }),
        fc.double({ min: 0.1, max: 600, noNaN: true }),
        ident,
        (tools, timeout, name) => {
          const settings = buildApprovalSettings(approvalAgent(tools, handler, timeout, name));
          expect(settings).not.toBeNull();
          expect(new Set(settings?.tools)).toEqual(new Set(tools));
          expect(settings?.handler).toBe(handler);
          expect(settings?.timeout).toBe(timeout);
          expect(settings?.agentName).toBe(name);
        },
      ),
      runs,
    );
  });

  /** Settings that gate nothing would make every call pay for a feature nobody enabled. */
  it("test_an_agent_with_nothing_declared_produces_none", () => {
    fc.assert(
      fc.property(ident, (name) => {
        expect(buildApprovalSettings(approvalAgent([], handler, 30, name))).toBeNull();
      }),
      runs,
    );
  });

  it("test_an_agent_without_a_config_produces_none", () => {
    fc.assert(
      fc.property(ident, (name) => {
        expect(buildApprovalSettings({ name, config: null })).toBeNull();
      }),
      runs,
    );
  });

  /** Declared but unwired must reach the gate, which refuses loudly; null would silently ungate. */
  it("test_declared_without_a_handler_still_produces_settings", () => {
    fc.assert(
      fc.property(fc.uniqueArray(ident, { minLength: 1, maxLength: 4 }), (tools) => {
        const settings = buildApprovalSettings(approvalAgent(tools, null));
        expect(settings).not.toBeNull();
        expect(settings?.handler).toBeNull();
      }),
      runs,
    );
  });
});

describe("TestTheRunnerPassesThemDown", () => {
  /** The agent's own executor: the path most deployments take (the FIRST call). */
  it("test_the_run_path_passes_approval", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (tool) => {
        const [first] = await runToolService(tool);
        expect(first?.approval).not.toBeNull();
        expect(approvalTools(first as Record<string, unknown>)).toEqual([tool]);
      }),
      runs,
    );
  });

  /** The second site: an agent with no executor of its own. */
  it("test_the_global_fallback_passes_approval", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (tool) => {
        const calls = await runToolService(tool, [], false);
        expect(calls).toHaveLength(1);
        expect(approvalTools(calls[0] as Record<string, unknown>)).toEqual([tool]);
      }),
      runs,
    );
  });

  /** Every executeToolCalls call site in the module passes approval. */
  it("test_both_call_sites_pass_approval", () => {
    const src = readFileSync(
      new URL("../../src/services/tool-service.ts", import.meta.url),
      "utf8",
    );
    const calls = src.split("executeToolCalls(").length - 1;
    const passes = src.split("approval:").length - 1;
    expect(calls).toBeGreaterThan(0);
    expect(passes).toBeGreaterThanOrEqual(calls);
  });
});

/** The run's data labels reach the approval gate with or without a policy store. */
describe("TestTheRunTaintReachesTheApprovalRequest", () => {
  const labels = fc.uniqueArray(label, { minLength: 1, maxLength: 3 });

  it("test_the_agent_executor_site_passes_labels_without_a_policy_store", async () => {
    await fc.assert(
      fc.asyncProperty(ident, labels, async (tool, ls) => {
        const [first] = await runToolService(tool, ls);
        expect(first?.policyStore).toBeNull();
        expect(first?.dataLabels).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  it("test_the_global_executor_site_passes_labels_without_a_policy_store", async () => {
    await fc.assert(
      fc.asyncProperty(ident, labels, async (tool, ls) => {
        const calls = await runToolService(tool, ls, false);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.dataLabels).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  /** With no store there is no policy check, so still no subject. */
  it("test_the_policy_subject_still_needs_a_policy_store", async () => {
    await fc.assert(
      fc.asyncProperty(ident, labels, async (tool, ls) => {
        for (const call of await runToolService(tool, ls)) {
          expect(call.policyStore).toBeNull();
          expect(call.subject).toBeNull();
        }
      }),
      runs,
    );
  });

  /** End to end: ToolService -> a real ToolExecutor -> the handler. */
  it("test_a_reviewer_sees_the_taint_through_the_real_gate", async () => {
    await fc.assert(
      fc.asyncProperty(ident, labels, async (tool, ls) => {
        const seen: ToolApprovalRequest[] = [];
        const reviewer: ToolApprovalHandler = async (req) => {
          seen.push(req);
          return new ToolApprovalDecision({ approved: true, reviewer: "alice" });
        };
        const ex = new ToolExecutor({ config: new ToolExecutorConfig({ timeoutSeconds: 30 }) });
        ex.toolRegistry = new Map([
          [
            tool,
            [
              { name: "clinic" } as unknown as MCPServer,
              { name: tool, inputSchema: { type: "object" } },
            ],
          ],
        ]);
        const invoke = vi
          .spyOn(MCPUtil, "invokeMcpToolWithArtifact")
          .mockResolvedValue([
            "sent",
            new MCPToolArtifact({ toolName: tool, serverName: "clinic", textContent: "sent" }),
          ]);
        const agent = approvalAgent([tool], reviewer);
        agent.toolExecutor = ex;
        const context = new RunContext({ runId: "r1", traceId: "t1", dataLabels: new Set(ls) });
        await new ToolService().executeToolCall(agent, toolCall(tool, "c1"), context);
        expect(seen.length).toBeGreaterThan(0);
        expect(new Set(seen[0]?.dataLabels)).toEqual(new Set(ls));
        invoke.mockRestore();
      }),
      runs,
    );
  });
});
