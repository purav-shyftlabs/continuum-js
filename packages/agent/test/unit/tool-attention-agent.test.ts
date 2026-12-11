// Ported from tests/unit/tools/test_tool_attention.py @ continuum 2.1.0 (fa2f7de)
// The cases that need BaseAgent / Handoff; the tool attention itself lives in @shyftlabs/continuum-tools
// (04-WP5, packages/tools/test/unit/tool-attention.test.ts), which cannot depend on this package.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  _BUILTIN_ALWAYS_PROMOTE,
  HANDOFF_TOOL_PREFIX as ROUTER_HANDOFF_PREFIX,
  ToolAttentionConfig,
  ToolAttentionRouter,
  toolName,
} from "../../../tools/src/attention/index.js";
import { AgentConfig, BaseAgent } from "../../src/index.js";
import { HANDOFF_TOOL_PREFIX, Handoff } from "../../src/types/handoff.js";

const dictTool = (name: string, description: string) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: {} } },
});

describe("TestToolAttentionRouterRoute", () => {
  it("test_always_includes_handoff_tools", async () => {
    const realName = toolName(
      new Handoff({ targetAgent: "billing", description: "Billing" }).toToolDefinition(),
    );
    expect(realName, "handoff naming changed; update the router too").toBe("handoff_to_billing");
    expect(ROUTER_HANDOFF_PREFIX).toBe(HANDOFF_TOOL_PREFIX); // the router keeps its own copy

    const router = new ToolAttentionRouter(new ToolAttentionConfig({ minTools: 3 }));
    router._initialized = true;
    router._registry._ready = true;
    vi.spyOn(router._registry, "search").mockResolvedValue(["search"]);
    const tools = ["search", realName, "checkout", "get_cart", "delete"].map((n) =>
      dictTool(n, `Does ${n}`),
    );
    const result = await router.route([{ role: "user", content: "find dog food" }], tools, {
      metadata: {},
    });
    expect((result ?? []).map(toolName)).toContain(realName);
  });
});

describe("TestBuiltinAlwaysPromoteStaysUnnamespaced", () => {
  it("test_every_builtin_entry_corresponds_to_a_real_tool_name", () => {
    overrideSettings({ headroomEnabled: true });
    const agent = new BaseAgent({
      name: "t",
      instructions: "x",
      tools: [dictTool("search", "Search")],
      config: new AgentConfig({ reactMode: true }),
    });
    const names = new Set(agent.getToolsForLlm().map(toolName));
    expect([..._BUILTIN_ALWAYS_PROMOTE].filter((n) => !names.has(n))).toEqual([]);
  });
});
