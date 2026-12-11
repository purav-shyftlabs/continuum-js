// TS-only: buildApprovalSettings and warnIfTaintRuleUnfed (spec 01 §3.3), which test_tool_approval.py
// reaches only through the executor wiring (01-WP3). Every unwired or malformed path must still
// produce a gate that denies, never silently drop it.
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  __resetApprovalStateForTests,
  AgentConfig,
  AgentMemoryConfig,
  BaseAgent,
  buildApprovalSettings,
  ToolApprovalDecision,
  type ToolApprovalHandler,
  warnIfTaintRuleUnfed,
} from "../../src/index.js";

afterEach(() => __resetApprovalStateForTests());

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 25 });
};
const ident = fc.stringMatching(/^[a-z][a-z0-9_]{0,12}$/);
const patterns = fc.uniqueArray(fc.stringMatching(/^[a-z*?_]{1,10}$/), {
  minLength: 1,
  maxLength: 4,
});
const yes: ToolApprovalHandler = async () => new ToolApprovalDecision({ approved: true });

const warnings = (fn: () => void): string[] => {
  const logs = captureLogs({ logger: "continuum.agent.approval" });
  fn();
  return logs.records.filter((r) => r.levelname === "WARNING").map((r) => r.getMessage());
};

describe("buildApprovalSettings", () => {
  it("is null when nothing is declared (an app that never enabled it pays nothing)", () => {
    expect(buildApprovalSettings(new BaseAgent({ name: "a" }))).toBeNull();
    expect(buildApprovalSettings({ name: "a", config: null })).toBeNull();
    expect(buildApprovalSettings({ name: "a" })).toBeNull();
  });

  it("returns settings even without a handler, so the gate can refuse loudly", () => {
    run(
      fc.property(
        ident,
        patterns,
        fc.double({ min: 0.01, max: 120, noNaN: true }),
        (name, pats, t) => {
          __resetApprovalStateForTests();
          let s: ReturnType<typeof buildApprovalSettings> = null;
          const logged = warnings(() => {
            s = buildApprovalSettings(
              new BaseAgent({
                name,
                config: new AgentConfig({ toolApproval: pats, approvalTimeout: t }),
              }),
            );
          });
          expect(s).not.toBeNull();
          const settings = s as unknown as NonNullable<ReturnType<typeof buildApprovalSettings>>;
          expect(settings.handler).toBeNull();
          expect([...settings.tools].sort()).toEqual([...pats].sort());
          expect([settings.timeout, settings.agentName]).toEqual([t, name]);
          for (const p of pats.filter((x) => !/[*?[]/.test(x)))
            expect(settings.covers(p)).toBe(true);
          expect(logged).toHaveLength(1);
          expect(logged[0]).toContain(`declares tool_approval=['`);
        },
      ),
    );
  });

  it("passes the handler through and stays quiet when wired", () => {
    run(
      fc.property(ident, patterns, (name, pats) => {
        const agent = new BaseAgent({
          name,
          config: new AgentConfig({ toolApproval: pats, approvalHandler: yes }),
        });
        let s: ReturnType<typeof buildApprovalSettings> = null;
        expect(warnings(() => (s = buildApprovalSettings(agent)))).toEqual([]);
        expect((s as unknown as { handler: unknown }).handler).toBe(yes);
      }),
    );
  });

  it("raises on a non-numeric timeout, as Python's float() does", () => {
    const agent = {
      name: "a",
      config: { toolApproval: ["x"], approvalHandler: yes, approvalTimeout: null },
    };
    expect(() => buildApprovalSettings(agent as never)).toThrow();
  });
});

describe("warnIfTaintRuleUnfed", () => {
  const taintHandler = (labels: Set<string>): ToolApprovalHandler =>
    Object.assign(async () => new ToolApprovalDecision({ approved: true }), {
      taintRuleLabels: labels,
    });

  it("warns once per agent when the rule has labels but the agent declares no sources", () => {
    run(
      fc.property(ident, fc.uniqueArray(ident, { minLength: 1, maxLength: 3 }), (name, ls) => {
        __resetApprovalStateForTests();
        const agent = new BaseAgent({ name });
        const logged = warnings(() => {
          warnIfTaintRuleUnfed(agent, taintHandler(new Set(ls)));
          warnIfTaintRuleUnfed(agent, taintHandler(new Set(ls)));
        });
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain(`Agent '${name}' uses an approval handler`);
      }),
    );
  });

  it("is quiet when labels are declared, the rule is empty, or the attribute is not a Set", () => {
    run(
      fc.property(ident, ident, (name, tool) => {
        __resetApprovalStateForTests();
        const declaredTool = new BaseAgent({
          name,
          config: new AgentConfig({ toolDataLabels: { [tool]: new Set(["untrusted"]) } }),
        });
        const declaredScope = new BaseAgent({
          name,
          memoryConfig: new AgentMemoryConfig({ scopeDataLabels: { user: new Set(["pii"]) } }),
        });
        const bare = new BaseAgent({ name });
        const proxy = Object.assign(async () => new ToolApprovalDecision({ approved: true }), {
          taintRuleLabels: ["untrusted"],
        });
        expect(
          warnings(() => {
            warnIfTaintRuleUnfed(declaredTool, taintHandler(new Set(["x"])));
            warnIfTaintRuleUnfed(declaredScope, taintHandler(new Set(["x"])));
            warnIfTaintRuleUnfed(bare, taintHandler(new Set()));
            warnIfTaintRuleUnfed(bare, proxy as unknown as ToolApprovalHandler);
            warnIfTaintRuleUnfed(bare, null);
          }),
        ).toEqual([]);
      }),
    );
  });
});
