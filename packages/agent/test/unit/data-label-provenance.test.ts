// Ported from tests/unit/test_data_label_provenance.py @ continuum 2.1.0 (fa2f7de)
// Data-label PROVENANCE tainting, plumbing and tool side: RunContext.taint, run-level seeding, and
// tool provenance through ToolService (including the batch pre-taint that gates siblings). The
// MemoryService cases are in data-label-provenance-memory.test.ts; the MemoryClient write-stamping
// and message-builder cases in execution/data-label-provenance-builder.test.ts. Labels and tool
// names are generated.
import { PolicyStore } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentConfig,
  createRunContext,
  RunContext,
  RunnerConfig,
  ToolService,
} from "../../src/index.js";
import { agentWith, fakeExecutor, ident, label, runs, toolCall } from "./services-fakes.js";

const labels = fc.uniqueArray(label, { minLength: 1, maxLength: 3 });

describe("TestRunContextTaint", () => {
  it("test_taint_adds_a_label", () => {
    fc.assert(
      fc.property(label, (l) => {
        const ctx = new RunContext({ runId: "r1" });
        ctx.taint(l);
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });

  it("test_taint_multiple_and_is_set_semantics", () => {
    fc.assert(
      fc.property(labels, (ls) => {
        const ctx = new RunContext({ runId: "r1" });
        ctx.taint(...ls);
        ctx.taint(ls[0] as string);
        expect(ctx.dataLabels).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  it("test_taint_no_args_is_noop", () => {
    const ctx = new RunContext({ runId: "r1" });
    ctx.taint();
    expect(ctx.dataLabels.size).toBe(0);
  });
});

describe("TestRunLevelProvenance", () => {
  it("test_create_run_context_seeds_data_labels", () => {
    fc.assert(
      fc.property(labels, (ls) => {
        expect(createRunContext({ dataLabels: ls }).dataLabels).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  it("test_create_run_context_defaults_empty", () => {
    expect(createRunContext().dataLabels.size).toBe(0);
  });
});

describe("TestToolProvenance", () => {
  const toolAgent = (tool: string, ls: string[]) =>
    agentWith({ toolDataLabels: { [tool]: new Set(ls) } }, fakeExecutor([tool, "plain_tool"]));

  it("test_config_field_defaults_empty", () => {
    expect(new AgentConfig().toolDataLabels).toEqual({});
  });

  it("test_declared_tool_result_taints_run", async () => {
    await fc.assert(
      fc.asyncProperty(ident, labels, async (tool, ls) => {
        const ctx = createRunContext();
        await new ToolService().executeToolCall(toolAgent(tool, ls), toolCall(tool), ctx);
        expect(ctx.dataLabels).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  it("test_undeclared_tool_does_not_taint", async () => {
    await fc.assert(
      fc.asyncProperty(
        ident.filter((t) => t !== "plain_tool"),
        labels,
        async (tool, ls) => {
          const ctx = createRunContext();
          await new ToolService().executeToolCall(toolAgent(tool, ls), toolCall("plain_tool"), ctx);
          expect(ctx.dataLabels.size).toBe(0);
        },
      ),
      runs,
    );
  });
});

/**
 * A fake executor that records the labels each tool is gated with and denies the exfil tool
 * whenever they contain the producer's label (the run is already tainted).
 */
function gateSimulatingAgent(l: string) {
  const seen: Record<string, Set<string>> = {};
  const executor = fakeExecutor(["lookup_patient", "send_referral_email"]);
  executor.executeToolCalls.mockImplementation(
    async (
      calls: { id: string; function: { name: string } }[],
      o: { dataLabels?: Set<string> },
    ) => {
      const tc = calls[0] as { id: string; function: { name: string } };
      seen[tc.function.name] = new Set(o.dataLabels ?? []);
      const denied = tc.function.name === "send_referral_email" && o.dataLabels?.has(l);
      return [
        {
          role: "tool",
          tool_call_id: tc.id,
          content: denied ? "POLICY DENIED: PHI exfiltration" : "ok",
        },
      ];
    },
  );
  const agent = agentWith(
    { toolDataLabels: { lookup_patient: new Set([l]) } },
    executor,
    {},
    "batch-agent",
  );
  agent.policyStore = new PolicyStore();
  return { agent, seen };
}

describe("TestBatchSiblingTaint", () => {
  /** The exfil tool listed BEFORE the producer still sees the producer's declared taint. */
  it("test_exfil_tool_listed_first_is_still_gated_against_sibling_taint", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const { agent, seen } = gateSimulatingAgent(l);
        const ctx = createRunContext();
        const results = await new ToolService().executeToolsBatch(
          agent,
          [toolCall("send_referral_email", "tc-1"), toolCall("lookup_patient", "tc-2")],
          ctx,
        );
        expect(seen.send_referral_email?.has(l)).toBe(true);
        expect(ctx.dataLabels).toEqual(new Set([l]));
        expect(results.some((r) => String(r.content).includes("POLICY DENIED"))).toBe(true);
      }),
      runs,
    );
  });

  it("test_parallel_batch_also_gated", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const { agent, seen } = gateSimulatingAgent(l);
        const svc = new ToolService({ config: new RunnerConfig({ parallelToolCalls: true }) });
        const results = await svc.executeToolsBatch(
          agent,
          [toolCall("lookup_patient", "tc-1"), toolCall("send_referral_email", "tc-2")],
          createRunContext(),
        );
        expect(seen.send_referral_email?.has(l)).toBe(true);
        expect(results.some((r) => String(r.content).includes("POLICY DENIED"))).toBe(true);
      }),
      runs,
    );
  });
});
