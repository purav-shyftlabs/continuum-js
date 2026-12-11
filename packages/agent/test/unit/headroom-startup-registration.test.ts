// Ported from tests/unit/llm/test_headroom_phase2.py @ continuum 2.1.0 (fa2f7de)
// TestStartupRegistration's BaseAgent cases: the retrieve tool is registered at startup, only for
// agents with regular tools, and tool attention always promotes it. The other classes are in
// @shyftlabs/continuum-headroom.
import { RETRIEVE_TOOL_NAME } from "@shyftlabs/continuum-headroom";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { _BUILTIN_ALWAYS_PROMOTE } from "@shyftlabs/continuum-tools/attention";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BaseAgent } from "../../src/index.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 20 });
};

const dummy = (name: string) => ({
  type: "function",
  function: { name, description: "d", parameters: { type: "object", properties: {} } },
});
const toolNames = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z_]{0,10}$/), {
  minLength: 1,
  maxLength: 4,
});
const names = (agent: BaseAgent): unknown[] =>
  agent.getToolsForLlm().map((t) => (t.function as { name?: unknown } | undefined)?.name);

describe("TestStartupRegistration", () => {
  it("test_tool_registered_when_enabled_and_agent_has_tools", () => {
    overrideSettings({ headroomEnabled: true });
    run(
      fc.property(toolNames, (ts) => {
        const agent = new BaseAgent({ name: "t", instructions: "x", tools: ts.map(dummy) });
        expect(names(agent)).toContain(RETRIEVE_TOOL_NAME);
      }),
    );
  });

  it("test_tool_absent_for_toolless_agent_even_when_enabled", () => {
    overrideSettings({ headroomEnabled: true });
    const agent = new BaseAgent({ name: "t", instructions: "x" });
    expect(names(agent)).not.toContain(RETRIEVE_TOOL_NAME);
  });

  it("test_tool_absent_when_headroom_disabled", () => {
    overrideSettings({ headroomEnabled: false });
    run(
      fc.property(toolNames, (ts) => {
        const agent = new BaseAgent({ name: "t", instructions: "x", tools: ts.map(dummy) });
        expect(names(agent)).not.toContain(RETRIEVE_TOOL_NAME);
      }),
    );
  });

  it("test_tool_attention_always_promotes_retrieve", () => {
    expect(_BUILTIN_ALWAYS_PROMOTE.has(RETRIEVE_TOOL_NAME)).toBe(true);
  });
});
