// Ported from tests/unit/agent/test_approval_system_one.py @ continuum 2.1.0 (fa2f7de)
// A System One approval handler: three outcomes. Auto-approves only when P(risky) is below a LOW
// threshold, sends everything else to a human (escalateTo), and refuses with no human. A classifier
// that cannot answer and the kill switch both fail closed. Tool names, arguments, labels and
// probabilities are generated.
import { AccessPolicy, PolicyStore, pyFixed, useActivePolicy } from "@shyftlabs/continuum-core";
import {
  type SystemOneClassifier,
  SystemOneNotConfiguredError,
  ValueError,
} from "@shyftlabs/continuum-system-one";
import { overrideSettings, useCleanSystemOneState } from "@shyftlabs/continuum-test-utils";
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
  AgentConfig,
  BaseAgent,
  RunContext,
  ToolApprovalDecision,
  type ToolApprovalRequest,
  ToolService,
} from "../../src/index.js";
import {
  DEFAULT_AUTO_APPROVE_BELOW,
  type SystemOneApprovalHandlerOptions,
} from "../../src/system-one-approval.js";
import {
  args,
  atOrAbove,
  below,
  cleanRequest,
  Down,
  handler,
  human,
  ident,
  label,
  rawHandler,
  request,
  runAsync,
  setClassifier,
  use,
  useApprovalContainer,
} from "./approval-system-one-fakes.js";

useCleanSystemOneState();
useApprovalContainer();

describe("TestConstruction", () => {
  it("test_no_backend_is_an_error", () => {
    expect(() => handler()).toThrow(SystemOneNotConfiguredError);
  });

  it("test_its_own_backend_spec_satisfies_it", () => {
    handler({ backend: "local:cross-encoder/nli-deberta-v3-small" });
  });

  it.each([
    ["0.0", 0.0],
    ["-0.1", -0.1],
    ["1.0", 1.0],
    ["1.5", 1.5],
  ])("test_the_threshold_must_be_strictly_between_zero_and_one[%s]", (id, bad) => {
    use(0.0);
    expect(() => handler({ autoApproveBelow: bad })).toThrow(
      new ValueError(`auto_approve_below must be in (0, 1), got ${id}`),
    );
    fc.assert(
      fc.property(
        fc.oneof(fc.double({ max: 0 }), fc.double({ min: 1 }), fc.constant(Number.NaN)),
        (b) => {
          expect(() => handler({ autoApproveBelow: b })).toThrow(ValueError);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("test_the_default_threshold_is_low", () => {
    expect(DEFAULT_AUTO_APPROVE_BELOW).toBe(0.1);
  });
});

describe("TestLowRiskIsApproved", () => {
  it("test_below_the_threshold_it_approves_without_a_human", async () => {
    await runAsync(
      fc.asyncProperty(below(DEFAULT_AUTO_APPROVE_BELOW), async (p) => {
        use(p);
        const h = human();
        const decision = await handler({ escalateTo: h })(request());
        expect(decision.approved).toBe(true);
        expect(decision.reviewer).toBe("system_one:fake:fake-1");
        expect(decision.reason).toContain(`P(risky)=${pyFixed(p, 2)}`);
        expect(h).not.toHaveBeenCalled();
      }),
    );
  });

  it("test_the_classifier_sees_the_call_its_arguments_and_the_run_taint", async () => {
    await runAsync(
      fc.asyncProperty(
        ident,
        args,
        fc.uniqueArray(label, { maxLength: 4 }),
        async (tool, a, ls) => {
          const backend = use(0.03);
          await handler()(request({ toolName: tool, arguments: a, dataLabels: new Set(ls) }));
          const [state, questions] = backend.calls[0] as [
            Record<string, unknown>,
            Record<string, { kind: string; true_criteria: unknown }>,
          ];
          expect(state.tool_call).toEqual({ name: tool, arguments: a });
          expect(state.run_data_labels).toEqual([...ls].sort());
          const qs = Object.values(questions);
          expect(qs).toHaveLength(1);
          expect(qs[0]?.kind).toBe("binary");
          expect(qs[0]?.true_criteria).toBeTruthy();
        },
      ),
    );
  });
});

describe("TestEverythingElseGoesToAPerson", () => {
  it("test_at_the_threshold_it_escalates", async () => {
    await runAsync(
      fc.asyncProperty(atOrAbove(DEFAULT_AUTO_APPROVE_BELOW), async (p) => {
        use(p);
        const h = human();
        const req = request();
        const decision = await handler({ escalateTo: h })(req);
        expect(h).toHaveBeenCalledTimes(1);
        expect(h.mock.calls[0]?.[0]).toBe(req);
        expect(decision.reviewer).toBe("alice");
      }),
    );
  });

  it("test_the_humans_refusal_is_returned", async () => {
    use(0.9);
    const decision = await handler({ escalateTo: human(false) })(request());
    expect(decision.approved).toBe(false);
  });

  it("test_the_humans_deferral_is_returned", async () => {
    use(0.9);
    const decision = await handler({ escalateTo: human(false, true) })(request());
    expect(decision.deferred).toBe(true);
  });

  it("test_with_no_human_a_risky_call_is_refused", async () => {
    await runAsync(
      fc.asyncProperty(atOrAbove(DEFAULT_AUTO_APPROVE_BELOW), async (p) => {
        use(p);
        const decision = await handler()(request());
        expect(decision.approved).toBe(false);
        expect(decision.deferred).toBe(false);
        expect(decision.reason).toBe(
          `Classified risky: P(risky)=${pyFixed(p, 2)} >= 0.1 (system_one:fake:fake-1); no human reviewer is configured.`,
        );
      }),
    );
  });
});

describe("TestItFailsClosed", () => {
  const useDown = () => {
    setClassifier(new Down() as unknown as SystemOneClassifier);
  };

  it("test_a_failing_classifier_goes_to_the_human", async () => {
    useDown();
    const h = human();
    const decision = await handler({ escalateTo: h })(request());
    expect(h).toHaveBeenCalledTimes(1);
    expect(decision.reviewer).toBe("alice");
  });

  it("test_a_failing_classifier_with_no_human_refuses", async () => {
    useDown();
    const decision = await handler()(request());
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe(
      "The risk classifier could not answer (SystemOneBackendError); no human reviewer is configured.",
    );
  });

  it("test_an_egress_denial_goes_to_the_human", async () => {
    const backend = use(0.0, "remote");
    const store = new PolicyStore({
      policies: [
        new AccessPolicy({
          name: "phi-local",
          subjects: ["phi"],
          resources: ["system_one:remote:*"],
          effect: "deny",
        }),
      ],
    });
    const h = human();
    await useActivePolicy(store, "banker", { data_labels: new Set(["phi"]) }, () =>
      handler({ escalateTo: h })(request()),
    );
    expect(h).toHaveBeenCalledTimes(1);
    expect(backend.calls).toEqual([]);
  });

  it("test_the_kill_switch_goes_to_the_human", async () => {
    const backend = use(0.0);
    overrideSettings({ systemOneDisabled: true });
    const h = human();
    await handler({ escalateTo: h })(request());
    expect(h).toHaveBeenCalledTimes(1);
    expect(backend.calls).toEqual([]);
  });

  it("test_the_kill_switch_with_no_human_refuses", async () => {
    use(0.0);
    overrideSettings({ systemOneDisabled: true });
    const decision = await handler()(request());
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe(
      "System One is disabled (SYSTEM_ONE_DISABLED); no human reviewer is configured.",
    );
  });
});

describe("TestOnlyAllowListedToolsAreAutoApproved", () => {
  it("test_the_allow_list_is_required", () => {
    use(0.0);
    expect(() => rawHandler({} as SystemOneApprovalHandlerOptions)).toThrow(TypeError);
    for (const name of ["get_*", ""]) {
      expect(() => rawHandler({ autoApproveTools: name })).toThrow(
        "auto_approve_tools must be a collection of patterns, not a string",
      );
      expect(() => rawHandler({ autoApproveTools: ["*"], noAutoApproveWithLabels: name })).toThrow(
        "no_auto_approve_with_labels must be a collection of patterns, not a string",
      );
    }
  });

  it("test_a_tool_not_on_the_list_goes_to_a_person_without_asking", async () => {
    await runAsync(
      fc.asyncProperty(ident, async (suffix) => {
        const backend = use(0.0);
        const h = human();
        await rawHandler({ autoApproveTools: ["get_*"], escalateTo: h })(
          cleanRequest({ toolName: `forward_${suffix}` }),
        );
        expect(h).toHaveBeenCalledTimes(1);
        expect(backend.calls).toEqual([]);
      }),
    );
  });

  it("test_a_tool_not_on_the_list_with_no_human_is_refused", async () => {
    await runAsync(
      fc.asyncProperty(ident, async (suffix) => {
        use(0.0);
        const tool = `forward_${suffix}`;
        const decision = await rawHandler({ autoApproveTools: ["get_*"] })(
          cleanRequest({ toolName: tool }),
        );
        expect(decision.approved).toBe(false);
        expect(decision.reason).toBe(
          `'${tool}' is not in auto_approve_tools; no human reviewer is configured.`,
        );
      }),
    );
  });

  it("test_a_listed_tool_can_be_auto_approved", async () => {
    await runAsync(
      fc.asyncProperty(ident, async (suffix) => {
        use(0.02);
        const decision = await rawHandler({ autoApproveTools: ["get_*"] })(
          cleanRequest({ toolName: `get_${suffix}` }),
        );
        expect(decision.approved).toBe(true);
      }),
    );
  });

  it("test_an_empty_list_auto_approves_nothing", async () => {
    await runAsync(
      fc.asyncProperty(ident, async (tool) => {
        const backend = use(0.0);
        const decision = await rawHandler({ autoApproveTools: new Set() })(
          cleanRequest({ toolName: tool }),
        );
        expect(decision.approved).toBe(false);
        expect(backend.calls).toEqual([]);
      }),
    );
  });
});

describe("TestATaintedRunIsNeverAutoApproved", () => {
  it("test_by_default_any_label_blocks_auto_approval", async () => {
    await runAsync(
      fc.asyncProperty(fc.uniqueArray(label, { minLength: 1, maxLength: 4 }), async (ls) => {
        const backend = use(0.0);
        const h = human();
        await rawHandler({ autoApproveTools: ["*"], escalateTo: h })(
          request({ toolName: "get_weather", dataLabels: new Set(ls) }),
        );
        expect(h).toHaveBeenCalledTimes(1);
        expect(backend.calls).toEqual([]);
      }),
    );
  });

  it("test_a_clean_run_can_still_be_auto_approved", async () => {
    use(0.02);
    const decision = await rawHandler({ autoApproveTools: ["*"] })(cleanRequest());
    expect(decision.approved).toBe(true);
  });

  it("test_the_labels_can_be_narrowed", async () => {
    use(0.02);
    const h = rawHandler({ autoApproveTools: ["*"], noAutoApproveWithLabels: ["untrusted"] });
    const pii = await h(request({ dataLabels: new Set(["pii"]) }));
    const untrusted = await h(request({ dataLabels: new Set(["untrusted", "pii"]) }));
    expect(pii.approved).toBe(true);
    expect(untrusted.approved).toBe(false);
  });

  it("test_labels_are_globs", async () => {
    await runAsync(
      fc.asyncProperty(fc.string(), async (rest) => {
        use(0.02);
        const h = rawHandler({ autoApproveTools: ["*"], noAutoApproveWithLabels: ["web_*"] });
        const decision = await h(request({ dataLabels: new Set([`web_${rest}`]) }));
        expect(decision.approved).toBe(false);
      }),
    );
  });

  it("test_the_refusal_names_the_label", async () => {
    await runAsync(
      fc.asyncProperty(fc.uniqueArray(label, { minLength: 1, maxLength: 4 }), async (ls) => {
        use(0.0);
        const decision = await rawHandler({ autoApproveTools: ["*"] })(
          request({ dataLabels: new Set(ls) }),
        );
        const repr = `[${[...ls]
          .sort()
          .map((l) => `'${l}'`)
          .join(", ")}]`;
        expect(decision.reason).toBe(
          `The run carries data label(s) ${repr}, which rule out auto-approval ` +
            "(no_auto_approve_with_labels); no human reviewer is configured.",
        );
      }),
    );
  });

  /**
   * The case that motivated the rule, through the real ToolService and ToolExecutor, with NO policy
   * store. read_email taints the run; the injected forward_email that follows is not auto-approved,
   * although the classifier scores it harmless.
   */
  it("test_the_email_scenario_end_to_end", async () => {
    await runAsync(
      fc.asyncProperty(label, async (l) => {
        const backend = use(0.0);
        const asked: ToolApprovalRequest[] = [];
        const refuse = vi.fn(async (req: ToolApprovalRequest) => {
          asked.push(req);
          return new ToolApprovalDecision({ approved: false, reviewer: "alice" });
        });
        const ex = new ToolExecutor({ config: new ToolExecutorConfig({ timeoutSeconds: 30 }) });
        const server = { name: "mail" } as unknown as MCPServer;
        ex.toolRegistry = new Map(
          ["read_email", "forward_email"].map((n) => [
            n,
            [server, { name: n, inputSchema: { type: "object" } }],
          ]),
        );
        const invoke = vi
          .spyOn(MCPUtil, "invokeMcpToolWithArtifact")
          .mockResolvedValue([
            "ok",
            new MCPToolArtifact({ toolName: "t", serverName: "mail", textContent: "ok" }),
          ]);
        const agent = new BaseAgent({
          name: "mail",
          instructions: "x",
          config: new AgentConfig({
            toolDataLabels: { read_email: new Set([l]) },
            toolApproval: ["forward_email"],
            approvalHandler: rawHandler({ autoApproveTools: ["*"], escalateTo: refuse }),
          }),
        });
        agent.toolExecutor = ex;
        const svc = new ToolService();
        const context = new RunContext({ runId: "r1" });
        const tc = (name: string, a: string) => ({
          id: `c-${name}`,
          function: { name, arguments: a },
        });

        await svc.executeToolCall(agent, tc("read_email", "{}"), context);
        expect(context.dataLabels.has(l)).toBe(true);
        await svc
          .executeToolCall(agent, tc("forward_email", '{"email_id": 17}'), context)
          .catch(() => undefined);
        expect(asked.length).toBeGreaterThan(0);
        expect(new Set(asked[0]?.dataLabels)).toEqual(new Set([l]));
        expect(backend.calls).toEqual([]);
        invoke.mockRestore();
      }),
    );
  });
});
