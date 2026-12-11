// Ported from tests/unit/agent/test_security_posture.py @ continuum 2.1.0 (fa2f7de)
// An agent with side-effectful tools and no policy_store surfaces it at construction: a warning by
// default, a hard error under strict_security. Benign-only agents and authorized agents stay
// silent. Tool names are generated around the sensitive/benign vocabulary.
import { PolicyStore } from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentConfig, AgentConfigurationError, BaseAgent } from "../../src/index.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 30 });
};

const tool = (name: string) => ({
  type: "function",
  function: { name, description: `${name} tool`, parameters: {} },
});

const affix = fc.constantFrom("", "x_", "bulk_", "_v2", "s");
const sensitiveName = fc
  .tuple(
    affix,
    fc.constantFrom("delete", "Send", "PAY", "transfer", "exec", "reset", "upload"),
    affix,
  )
  .map(([a, w, b]) => `${a}${w}${b}`);
const benignName = fc
  .tuple(
    fc.constantFrom("get", "lookup", "list", "fetch", "read"),
    fc.constantFrom("_weather", "_city", "_status"),
  )
  .map(([a, b]) => `${a}${b}`);

/** Warnings logged by continuum.agent.base during `fn` (the Python test spies on _logger.warning). */
function warningsDuring(fn: () => void): string[] {
  const logs = captureLogs({ logger: "continuum.agent.base" });
  const start = logs.records.length;
  fn();
  return logs.records
    .slice(start)
    .filter((r) => r.levelname === "WARNING")
    .map((r) => r.getMessage());
}

describe("TestSecurityPostureWarning", () => {
  it("test_sensitive_tool_without_auth_warns", () => {
    run(
      fc.property(sensitiveName, fc.array(benignName, { maxLength: 3 }), (sensitive, benign) => {
        const warnings = warningsDuring(
          () =>
            new BaseAgent({
              name: "support",
              instructions: "help",
              tools: [tool(sensitive), ...benign.map(tool)],
            }),
        );
        expect(warnings.some((m) => m.includes(sensitive) && m.includes("UNAUTHORIZED"))).toBe(
          true,
        );
      }),
    );
  });

  it("test_benign_tools_do_not_warn", () => {
    run(
      fc.property(fc.array(benignName, { maxLength: 4 }), (names) => {
        const warnings = warningsDuring(
          () => new BaseAgent({ name: "weatherbot", instructions: "help", tools: names.map(tool) }),
        );
        expect(warnings).toEqual([]);
      }),
    );
  });

  it("test_policy_store_suppresses_warning", () => {
    run(
      fc.property(sensitiveName, (name) => {
        const warnings = warningsDuring(
          () =>
            new BaseAgent({
              name: "support",
              instructions: "help",
              tools: [tool(name)],
              policyStore: PolicyStore.defaultDeny(),
            }),
        );
        expect(warnings).toEqual([]);
      }),
    );
  });
});

describe("TestSecurityPostureStrict", () => {
  it("test_strict_security_raises_on_sensitive_tool_without_auth", () => {
    run(
      fc.property(sensitiveName, (name) => {
        const build = () =>
          new BaseAgent({
            name: "support",
            instructions: "help",
            tools: [tool(name)],
            config: new AgentConfig({ strictSecurity: true }),
          });
        expect(build).toThrow(AgentConfigurationError);
        expect(build).toThrow(/UNAUTHORIZED/);
      }),
    );
  });

  it("test_strict_security_ok_when_authorized", () => {
    run(
      fc.property(sensitiveName, (name) => {
        const agent = new BaseAgent({
          name: "support",
          instructions: "help",
          tools: [tool(name)],
          policyStore: PolicyStore.defaultDeny(),
          config: new AgentConfig({ strictSecurity: true }),
        });
        expect(agent.name).toBe("support");
      }),
    );
  });

  it("test_strict_security_ok_when_only_benign_tools", () => {
    run(
      fc.property(fc.array(benignName, { maxLength: 4 }), (names) => {
        const agent = new BaseAgent({
          name: "weatherbot",
          instructions: "help",
          tools: names.map(tool),
          config: new AgentConfig({ strictSecurity: true }),
        });
        expect(agent.name).toBe("weatherbot");
      }),
    );
  });
});
