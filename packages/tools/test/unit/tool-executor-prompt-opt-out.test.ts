// Ported from tests/unit/tools/test_tool_context_prompt_opt_out.py @ continuum 2.1.0 (fa2f7de)
// TestTheExecutorKnowsWhichNamespacesOptedOut (04-WP4). The prompt and runner classes need the
// agent message builder and runner (01-WP6); TestTheStateRendersWithoutExcludedNamespaces is in
// tool-context-prompt-opt-out.test.ts.
import { describe, expect, it } from "vitest";
import { type MCPServer, ToolContextConfig, ToolExecutor } from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";

const server = (name: string, inject = true, namespace: string | null = null): MCPServer =>
  fakeServer(name, [], {
    contextConfig: new ToolContextConfig({ injectIntoSystemPrompt: inject, namespace }),
  });

const executor = (...servers: MCPServer[]) =>
  new ToolExecutor({ toolRegistry: new Map(servers.map((s) => [s, null])) });

describe("TestTheExecutorKnowsWhichNamespacesOptedOut", () => {
  it("test_a_server_that_opted_out_is_named_by_its_namespace", () => {
    const ex = executor(server("shop", false), server("orders"));
    expect(ex.namespacesKeptOutOfPrompt()).toEqual(new Set(["shop"]));
  });

  it("test_a_namespace_override_is_what_is_reported", () => {
    // Variables are stored under config.namespace when it is set, so that is the name to match.
    const ex = executor(server("shop-eu", false, "shop"));
    expect(ex.namespacesKeptOutOfPrompt()).toEqual(new Set(["shop"]));
  });

  it("test_a_shared_namespace_is_hidden_if_any_server_asks", () => {
    const ex = executor(server("shop-eu", false, "shop"), server("shop-us", true, "shop"));
    expect(ex.namespacesKeptOutOfPrompt()).toEqual(new Set(["shop"]));
  });

  it("test_the_default_hides_nothing", () => {
    expect(executor(server("shop")).namespacesKeptOutOfPrompt()).toEqual(new Set());
  });
});
