// Ported from tests/unit/tools/test_tool_attention.py @ continuum 2.1.0 (fa2f7de)
// The BaseAgent half of TestBuiltinAlwaysPromoteStaysUnnamespaced: both builtins are appended by
// getToolsForLlm under their bare names (never "<server>__think"). The rest of the file, and
// test_every_builtin_entry_corresponds_to_a_real_tool_name (needs _BUILTIN_ALWAYS_PROMOTE), port
// with tool attention (04-WP5).
import { RETRIEVE_TOOL_NAME } from "@shyftlabs/continuum-headroom";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { describe, expect, it } from "vitest";
import { AgentConfig, BaseAgent } from "../../src/index.js";

const dictTool = (name: string, description: string) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: {} } },
});
// Python's router._tool_name: the function name of a dict or object tool.
const toolName = (t: Record<string, unknown>): string =>
  String((t.function as { name?: unknown } | undefined)?.name ?? "");

describe("TestBuiltinAlwaysPromoteStaysUnnamespaced", () => {
  it("test_think_tool_is_registered_under_its_bare_name", () => {
    overrideSettings({ headroomEnabled: false });
    const agent = new BaseAgent({
      name: "t",
      instructions: "x",
      tools: [dictTool("search", "Search")],
      config: new AgentConfig({ reactMode: true }),
    });
    const names = agent.getToolsForLlm().map(toolName);
    expect(names).toContain("think");
    expect(names.filter((n) => n.endsWith("__think"))).toEqual([]);
  });

  it("test_retrieve_tool_is_registered_under_its_bare_name", () => {
    overrideSettings({ headroomEnabled: true });
    const agent = new BaseAgent({
      name: "t",
      instructions: "x",
      tools: [dictTool("search", "Search")],
    });
    const names = agent.getToolsForLlm().map(toolName);
    expect(names).toContain(RETRIEVE_TOOL_NAME);
    expect(names.filter((n) => n.endsWith(`__${RETRIEVE_TOOL_NAME}`))).toEqual([]);
  });
});
