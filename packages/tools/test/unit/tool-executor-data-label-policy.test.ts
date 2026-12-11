// Ported from tests/unit/tools/test_data_label_policy.py @ continuum 2.1.0 (fa2f7de)
import { AccessPolicy, PolicyDecision, PolicyStore } from "@shyftlabs/continuum-core";
import type { ToolCall } from "@shyftlabs/continuum-llm";
import { describe, expect, it, vi } from "vitest";
import {
  type MCPServer,
  type MCPTool,
  ToolAccessDeniedError,
  ToolExecutor,
} from "../../src/index.js";

function executorWithTool(name: string): ToolExecutor {
  const ex = new ToolExecutor();
  // The policy check runs right after this lookup, before any execution: placeholders suffice.
  ex.toolRegistry = new Map([[name, [{} as MCPServer, {} as MCPTool]]]);
  return ex;
}

const call = (name: string): ToolCall => ({
  id: "tc-1",
  type: "function",
  function: { name, arguments: "{}" },
});

const store = (decision: PolicyDecision) => ({ check: vi.fn(() => decision) });

describe("TestDataLabelToolPolicy", () => {
  it("test_labels_are_passed_as_additional_subjects", async () => {
    const ps = store(new PolicyDecision({ allowed: true, reason: "ok" }));
    // Allowed: it proceeds past the gate; whatever execution does with the placeholders after is
    // swallowed (Python raises, here the failure comes back as an error envelope).
    await executorWithTool("send_email")
      .executeToolCall(call("send_email"), {
        policyStore: ps,
        subject: "agent",
        dataLabels: new Set(["pii", "financial"]),
      })
      .catch(() => {});
    expect(ps.check).toHaveBeenCalledTimes(1);
    expect(ps.check).toHaveBeenCalledWith(["agent", "financial", "pii"], "tool:send_email");
  });

  it("test_deny_by_label_raises_tool_access_denied", async () => {
    const ps = store(
      new PolicyDecision({ allowed: false, policyName: "no_pii_email", reason: "deny" }),
    );
    await expect(
      executorWithTool("send_email").executeToolCall(call("send_email"), {
        policyStore: ps,
        subject: "agent",
        dataLabels: new Set(["pii"]),
      }),
    ).rejects.toBeInstanceOf(ToolAccessDeniedError);
    expect(ps.check).toHaveBeenCalledTimes(1);
    expect(ps.check).toHaveBeenCalledWith(["agent", "pii"], "tool:send_email");
  });

  it("test_no_labels_passes_plain_subject_string", async () => {
    const ps = store(new PolicyDecision({ allowed: false, policyName: "p", reason: "deny" }));
    await expect(
      executorWithTool("send_email").executeToolCall(call("send_email"), {
        policyStore: ps,
        subject: "agent",
        dataLabels: null,
      }),
    ).rejects.toBeInstanceOf(ToolAccessDeniedError);
    expect(ps.check).toHaveBeenCalledTimes(1);
    expect(ps.check).toHaveBeenCalledWith("agent", "tool:send_email");
  });
});

const deny = (resource: string) =>
  new AccessPolicy({ name: "no-exfil", subjects: ["*"], resources: [resource], effect: "deny" });

describe("TestNamespacedToolPolicyMatching", () => {
  it("test_bare_name_deny_does_not_match_namespaced_tool", () => {
    const s = new PolicyStore({ policies: [deny("tool:send_referral_email")] });
    // No rule matched, so default_effect ("allow") wins.
    expect(s.check("agent", "tool:clinic__send_referral_email").allowed).toBe(true);
  });

  it("test_leading_glob_deny_matches_both_shapes", () => {
    const s = new PolicyStore({ policies: [deny("tool:*send_referral_email")] });
    expect(s.check("agent", "tool:clinic__send_referral_email").allowed).toBe(false);
    expect(s.check("agent", "tool:send_referral_email").allowed).toBe(false);
  });

  it("test_exact_namespaced_resource_matches", () => {
    const s = new PolicyStore({ policies: [deny("tool:clinic__send_referral_email")] });
    expect(s.check("agent", "tool:clinic__send_referral_email").allowed).toBe(false);
  });

  it("test_per_server_glob_scopes_a_whole_server", () => {
    const s = PolicyStore.defaultDeny([
      new AccessPolicy({
        name: "weather-ok",
        subjects: ["*"],
        resources: ["tool:weather__*"],
        effect: "allow",
      }),
    ]);
    expect(s.check("agent", "tool:weather__get_forecast").allowed).toBe(true);
    expect(s.check("agent", "tool:crm__delete_record").allowed).toBe(false);
  });
});
