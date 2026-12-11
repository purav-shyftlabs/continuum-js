// Ported from tests/unit/agent/test_tool_approval.py @ continuum 2.1.0 (fa2f7de)
// A human-in-the-loop gate before a declared tool call (security finding F7). Fails closed: a
// gate that cannot answer has not approved. Tool names, arguments and labels are generated.
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  __resetApprovalStateForTests,
  AgentConfig,
  needsApproval,
  requestApproval,
  ToolApprovalDecision,
  type ToolApprovalHandler,
  ToolApprovalRequest,
  warnIfApprovalUnwired,
} from "../../src/index.js";

afterEach(() => __resetApprovalStateForTests());

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 30 });
};
const runAsync = (p: Parameters<typeof fc.assert>[0]): Promise<void> =>
  fc.assert(p, { numRuns: 10 }) as Promise<void>;

const ident = fc.stringMatching(/^[a-z][a-z0-9_]{0,15}$/);
const args = fc.dictionary(ident, fc.oneof(fc.integer(), fc.string(), fc.boolean()));
const labels = fc.uniqueArray(fc.constantFrom("external", "pii", "phi", "untrusted"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A reviewer who never answers (Python sleeps 10 s; a pending promise holds no timer). */
const never: ToolApprovalHandler = () => new Promise(() => {});

function request(tool = "send_referral_email", kwargs?: Record<string, unknown>) {
  return new ToolApprovalRequest({
    toolName: tool,
    arguments: kwargs ?? { to: "dr@example.com" },
    agentName: "clinic",
    runId: "r1",
    dataLabels: new Set(),
  });
}

/** Warnings continuum.agent.approval logs during `fn`. */
function approvalWarnings(fn: () => void): string[] {
  const logs = captureLogs({ logger: "continuum.agent.approval" });
  fn();
  return logs.records.filter((r) => r.levelname === "WARNING").map((r) => r.getMessage());
}

describe("TestWhichToolsNeedApproval", () => {
  it("test_an_exact_name_matches", () => {
    run(
      fc.property(ident, (name) => {
        expect(needsApproval(name, new Set([name]))).toBe(true);
      }),
    );
  });

  it("test_an_undeclared_tool_does_not", () => {
    run(
      fc.property(ident, ident, (a, b) => {
        fc.pre(a !== b);
        expect(needsApproval(a, new Set([b]))).toBe(false);
      }),
    );
  });

  it("test_globs_match_like_policy_resources", () => {
    run(
      fc.property(ident, ident, (server, tool) => {
        expect(needsApproval(`${server}__${tool}`, new Set([`${server}__*`]))).toBe(true);
        expect(needsApproval(`${server}__send_${tool}`, new Set(["*send_*"]))).toBe(true);
        fc.pre(!`${server}__lookup_${tool}`.includes("send_"));
        expect(needsApproval(`${server}__lookup_${tool}`, new Set(["*send_*"]))).toBe(false);
      }),
    );
  });

  it("test_nothing_declared_means_no_gate", () => {
    run(
      fc.property(fc.string(), (name) => {
        expect(needsApproval(name, new Set())).toBe(false);
      }),
    );
  });
});

describe("TestTheRequestCarriesWhatAReviewerNeeds", () => {
  it("test_arguments_are_present", () => {
    run(
      fc.property(fc.integer(), args, (amount, extra) => {
        const req = new ToolApprovalRequest({
          toolName: "transfer_funds",
          arguments: { ...extra, amount },
          agentName: "banker",
          runId: "r1",
          dataLabels: new Set(),
        });
        expect(req.arguments.amount).toBe(amount);
      }),
    );
  });

  it("test_the_run_taint_is_present", () => {
    run(
      fc.property(labels, (ls) => {
        const req = new ToolApprovalRequest({
          toolName: "send_referral_email",
          arguments: {},
          agentName: "clinic",
          runId: "r1",
          dataLabels: new Set(ls),
        });
        for (const l of ls) expect(req.dataLabels.has(l)).toBe(true);
      }),
    );
  });

  it("test_a_request_is_immutable", () => {
    const req = new ToolApprovalRequest({ toolName: "t", arguments: {}, agentName: "a" });
    expect(() => {
      (req as { toolName: string }).toolName = "something_else";
    }).toThrow();
  });
});

describe("TestAsking", () => {
  it("test_an_approval_lets_the_call_through", async () => {
    await runAsync(
      fc.asyncProperty(ident, async (reviewer) => {
        const yes: ToolApprovalHandler = async () =>
          new ToolApprovalDecision({ approved: true, reviewer });
        const decision = await requestApproval(request(), yes, 5);
        expect(decision.approved).toBe(true);
        expect(decision.reviewer).toBe(reviewer);
      }),
    );
  });

  it("test_a_refusal_is_reported_with_its_reason", async () => {
    await runAsync(
      fc.asyncProperty(fc.string(), async (reason) => {
        const no: ToolApprovalHandler = async () =>
          new ToolApprovalDecision({ approved: false, reviewer: "bob", reason });
        const decision = await requestApproval(request(), no, 5);
        expect(decision.approved).toBe(false);
        expect(decision.reason).toBe(reason);
      }),
    );
  });

  it("test_a_handler_that_raises_denies", async () => {
    await runAsync(
      fc.asyncProperty(fc.string({ minLength: 1 }), fc.boolean(), async (msg, sync) => {
        const broken: ToolApprovalHandler = sync
          ? () => {
              throw new Error(msg);
            }
          : async () => {
              throw new Error(msg);
            };
        const decision = await requestApproval(request(), broken, 5);
        expect(decision.approved).toBe(false);
        expect(decision.reason ?? "").toContain(msg);
      }),
    );
  });

  it("test_a_timeout_denies", async () => {
    const decision = await requestApproval(request(), never, 0.05);
    expect(decision.approved).toBe(false);
    expect((decision.reason ?? "").toLowerCase()).toContain("timed out");
    expect(decision.reason).toBe("No reviewer responded within 0.05s (timed out).");
  });

  it("test_a_handler_returning_junk_denies", async () => {
    const junk = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.boolean(),
      fc.string(),
      fc.record({ approved: fc.constant(true), reviewer: fc.string() }),
    );
    await runAsync(
      fc.asyncProperty(junk, async (j) => {
        const bad = (async () => j) as unknown as ToolApprovalHandler;
        const decision = await requestApproval(request(), bad, 5);
        expect(decision.approved, `${fc.stringify(j)} was treated as an approval`).toBe(false);
        expect(decision.reason).toBe("The approval handler did not return a ToolApprovalDecision.");
      }),
    );
  });

  it("test_the_handler_sees_the_request", async () => {
    await runAsync(
      fc.asyncProperty(fc.integer(), async (amount) => {
        const seen: ToolApprovalRequest[] = [];
        const record: ToolApprovalHandler = async (req) => {
          seen.push(req);
          return new ToolApprovalDecision({ approved: true });
        };
        await requestApproval(request("send_referral_email", { amount }), record, 5);
        expect(seen[0]?.arguments).toEqual({ amount });
      }),
    );
  });
});

describe("TestSerialisation", () => {
  it("test_two_approvals_in_one_turn_do_not_overlap", async () => {
    await runAsync(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (n) => {
        let concurrent = 0;
        let peak = 0;
        const slow: ToolApprovalHandler = async () => {
          concurrent += 1;
          peak = Math.max(peak, concurrent);
          await sleep(5);
          concurrent -= 1;
          return new ToolApprovalDecision({ approved: true });
        };
        await Promise.all(
          Array.from({ length: n }, (_, i) => requestApproval(request(`t${i}`), slow, 5)),
        );
        expect(peak, `${peak} handlers ran at once; approvals must serialise`).toBe(1);
      }),
    );
  });

  it("test_a_timeout_releases_the_lock", async () => {
    const quick: ToolApprovalHandler = async () => new ToolApprovalDecision({ approved: true });
    const [first, second] = await Promise.all([
      requestApproval(request("a"), never, 0.05),
      requestApproval(request("b"), quick, 5),
    ]);
    expect(first.approved).toBe(false);
    expect(second.approved, "the lock was not released after a timeout").toBe(true);
  });
});

describe("TestTheInertMechanismWarning", () => {
  it("test_declaring_tools_without_a_handler_is_reported", () => {
    run(
      fc.property(ident, fc.uniqueArray(ident, { minLength: 1, maxLength: 4 }), (agent, tools) => {
        __resetApprovalStateForTests();
        const hits = approvalWarnings(() => {
          warnIfApprovalUnwired(agent, new Set(tools), null);
          warnIfApprovalUnwired(agent, new Set(tools), null);
        }).filter((m) => m.toLowerCase().includes("approval"));
        expect(hits.length, `expected one warning per agent, got ${hits.length}`).toBe(1);
        for (const t of tools) expect(hits[0]).toContain(t);
      }),
    );
  });

  it("test_no_warning_when_properly_wired", () => {
    const handler: ToolApprovalHandler = async () => new ToolApprovalDecision({ approved: true });
    run(
      fc.property(fc.uniqueArray(ident, { minLength: 1, maxLength: 4 }), (tools) => {
        expect(
          approvalWarnings(() => warnIfApprovalUnwired("wired-agent", tools, handler)),
        ).toEqual([]);
      }),
    );
  });

  it("test_no_warning_when_nothing_is_declared", () => {
    run(
      fc.property(ident, (agent) => {
        expect(approvalWarnings(() => warnIfApprovalUnwired(agent, new Set(), null))).toEqual([]);
      }),
    );
  });
});

describe("TestAgentConfig", () => {
  it("test_the_defaults_gate_nothing", () => {
    const cfg = new AgentConfig();
    expect(cfg.toolApproval).toEqual(new Set());
    expect(cfg.approvalHandler).toBeNull();
  });

  it("test_the_timeout_default_is_http_safe", () => {
    const t = new AgentConfig().approvalTimeout;
    expect(t > 0 && t <= 60).toBe(true);
  });
});

describe("TestDeferral", () => {
  it("test_a_decision_can_say_deferred", () => {
    run(
      fc.property(fc.string(), (reason) => {
        const d = new ToolApprovalDecision({ approved: false, deferred: true, reason });
        expect(d.deferred).toBe(true);
        expect(d.approved).toBe(false);
      }),
    );
  });

  it("test_deferred_defaults_off_so_a_refusal_stays_a_refusal", () => {
    expect(new ToolApprovalDecision({ approved: false }).deferred).toBe(false);
    expect(new ToolApprovalDecision({ approved: true }).deferred).toBe(false);
  });

  it("test_an_approved_decision_cannot_also_be_deferred", () => {
    const build = () => new ToolApprovalDecision({ approved: true, deferred: true });
    expect(build).toThrow(/deferred/);
    try {
      build();
    } catch (e) {
      expect((e as Error).name).toBe("ValueError");
    }
  });

  it("test_a_deferring_handler_round_trips", async () => {
    await runAsync(
      fc.asyncProperty(fc.string(), async (reason) => {
        const parked: ToolApprovalRequest[] = [];
        const defer: ToolApprovalHandler = async (req) => {
          parked.push(req);
          return new ToolApprovalDecision({ approved: false, deferred: true, reason });
        };
        const decision = await requestApproval(request(), defer, 5);
        expect(decision.deferred).toBe(true);
        expect(parked).toHaveLength(1);
      }),
    );
  });

  it("test_a_timeout_is_a_refusal_not_a_deferral", async () => {
    const decision = await requestApproval(request(), never, 0.05);
    expect(decision.approved).toBe(false);
    expect(decision.deferred).toBe(false);
  });

  it("test_a_raising_handler_is_a_refusal_not_a_deferral", async () => {
    const broken: ToolApprovalHandler = async () => {
      throw new Error("queue unreachable");
    };
    const decision = await requestApproval(request(), broken, 5);
    expect(decision.approved).toBe(false);
    expect(decision.deferred).toBe(false);
  });
});
