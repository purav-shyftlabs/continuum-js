// Ported from tests/unit/tools/test_mcp_util.py @ continuum 2.1.0 (fa2f7de)
// The MCPUtil and ToolExecutor classes (04-WP4); TestBuildNamespacedToolName is in mcp-util.test.ts,
// TestDerivedServerNameFlag in mcp-util-derived-name.test.ts and the derived-name warnings in
// mcp-util-derived-warning.test.ts. MagicMock servers become plain fakes (fakeServer).
import { describe, expect, it, vi } from "vitest";
import {
  MCPError,
  type MCPServer,
  MCPServerFunction,
  type MCPTool,
  MCPUtil,
  ToolContextConfig,
  ToolContextVariable,
  ToolExecutor,
} from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";
import { captureLogs } from "./session-fakes.js";

const callToolResult = (structuredContent: Record<string, unknown> | null, text: string) => ({
  structuredContent: structuredContent ?? undefined,
  content: [{ type: "text", text }],
  isError: false,
});

const fakeTool = (): MCPTool => ({
  name: "get_data",
  description: "Get some data.",
  inputSchema: { type: "object", properties: {} },
});

const names = (tools: { function: { name: string } }[]) =>
  new Set(tools.map((t) => t.function.name));

describe("TestUseStructuredContentFlag", () => {
  const server = (use: boolean, sc: Record<string, unknown> | null, text: string) =>
    fakeServer("test-server", [], {
      useStructuredContent: use,
      callTool: vi.fn(async () => callToolResult(sc, text)),
    });

  it("test_flag_false_uses_content_not_structured", async () => {
    const s = server(false, { value: "from_structured" }, "from_content");
    const [text] = await MCPUtil.invokeMcpToolWithArtifact(s, fakeTool(), "{}");
    expect(text).toContain("from_content");
    expect(text).not.toContain("from_structured");
  });

  it("test_flag_true_uses_structured_content", async () => {
    const s = server(true, { value: "from_structured" }, "from_content");
    const [text] = await MCPUtil.invokeMcpToolWithArtifact(s, fakeTool(), "{}");
    expect(text).toContain("from_structured");
    expect(text).not.toContain("from_content");
  });

  it("test_flag_true_no_structured_content_falls_back_to_content", async () => {
    const s = server(true, null, "only_content");
    const [text] = await MCPUtil.invokeMcpToolWithArtifact(s, fakeTool(), "{}");
    expect(text).toContain("only_content");
  });

  it("test_artifact_always_captures_structured_content", async () => {
    const s = server(false, { key: "val" }, "text");
    const [, artifact] = await MCPUtil.invokeMcpToolWithArtifact(s, fakeTool(), "{}");
    expect(artifact.structuredContent).toEqual({ key: "val" });
  });
});

const echoServer = (name: string, extra: Record<string, unknown> = {}) =>
  new MCPServerFunction(name, [{ name: "echo", fn: () => "ok", description: "Echo" }], extra);

describe("TestNamespaceTools", () => {
  it("test_namespace_true_prefixes_tool_names", async () => {
    const a = fakeServer("server-a", ["search", "get"]);
    const b = fakeServer("server-b", ["list"]);
    const tools = await MCPUtil.getAllFunctionTools([a, b], { namespaceTools: true });
    const n = names(tools);
    expect(n.has("server-a__search")).toBe(true);
    expect(n.has("server-a__get")).toBe(true);
    expect(n.has("server-b__list")).toBe(true);
  });

  it("test_namespace_true_no_collision_error_on_duplicate_names", async () => {
    const tools = await MCPUtil.getAllFunctionTools(
      [fakeServer("server-a", ["search"]), fakeServer("server-b", ["search"])],
      { namespaceTools: true },
    );
    expect(names(tools)).toEqual(new Set(["server-a__search", "server-b__search"]));
    expect(tools).toHaveLength(2);
  });

  it("test_namespace_defaults_to_true", async () => {
    const tools = await MCPUtil.getAllFunctionTools([
      fakeServer("server-a", ["search"]),
      fakeServer("server-b", ["search"]),
    ]);
    expect(names(tools)).toEqual(new Set(["server-a__search", "server-b__search"]));
  });

  it("test_namespace_false_raises_on_duplicate_names", async () => {
    await expect(
      MCPUtil.getAllFunctionTools(
        [fakeServer("server-a", ["search"]), fakeServer("server-b", ["search"])],
        { namespaceTools: false },
      ),
    ).rejects.toBeInstanceOf(MCPError);
  });

  it("test_namespace_false_unique_names_no_error", async () => {
    const tools = await MCPUtil.getAllFunctionTools(
      [fakeServer("server-a", ["search"]), fakeServer("server-b", ["list"])],
      { namespaceTools: false },
    );
    expect(names(tools)).toEqual(new Set(["search", "list"]));
  });

  it("test_executor_namespace_true_stores_prefixed_keys", async () => {
    const server = echoServer("my-server");
    await server.connect();
    const executor = new ToolExecutor({
      toolRegistry: new Map([[server, null]]),
      namespaceTools: true,
    });
    await executor.initialize();
    expect(executor.toolRegistry.has("my-server__echo")).toBe(true);
    expect(executor.toolRegistry.has("echo")).toBe(false);
  });

  it("test_executor_defaults_to_namespaced_keys", async () => {
    const server = echoServer("my-server");
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();
    expect(executor.toolRegistry.has("my-server__echo")).toBe(true);
    expect(executor.toolRegistry.has("echo")).toBe(false);
  });

  it("test_executor_namespace_false_stores_plain_keys", async () => {
    const server = echoServer("my-server");
    const executor = new ToolExecutor({
      toolRegistry: new Map([[server, null]]),
      namespaceTools: false,
    });
    await executor.initialize();
    expect(executor.toolRegistry.has("echo")).toBe(true);
    expect(executor.toolRegistry.has("my-server__echo")).toBe(false);
  });
});

describe("TestNamespaceAppliedExactlyOnce", () => {
  it("test_get_function_tools_namespaces_by_default", async () => {
    const tools = await MCPUtil.getFunctionTools(fakeServer("weather", ["get_forecast"]));
    expect(names(tools)).toEqual(new Set(["weather__get_forecast"]));
  });

  it("test_get_function_tools_can_opt_out", async () => {
    const tools = await MCPUtil.getFunctionTools(fakeServer("weather", ["get_forecast"]), {
      namespaceTools: false,
    });
    expect(names(tools)).toEqual(new Set(["get_forecast"]));
  });

  it("test_get_all_function_tools_does_not_double_prefix", async () => {
    const tools = await MCPUtil.getAllFunctionTools([fakeServer("weather", ["get_forecast"])]);
    expect(names(tools)).toEqual(new Set(["weather__get_forecast"]));
  });
});

const readFileServer = (name: string) =>
  new MCPServerFunction(name, [{ name: "read_file", fn: () => "ok", description: "Read" }]);

describe("TestDuplicateRegistryKeyRaises", () => {
  it("test_duplicate_bare_names_raise", async () => {
    const executor = new ToolExecutor({
      toolRegistry: new Map([
        [readFileServer("server-a"), null],
        [readFileServer("server-b"), null],
      ]),
      namespaceTools: false,
    });
    const e = await executor.initialize().catch((err: unknown) => err);
    expect(e).toBeInstanceOf(MCPError);
    expect((e as Error).message).toMatch(/Duplicate tool name/);
  });

  it("test_same_server_name_collides_even_when_namespaced", async () => {
    const executor = new ToolExecutor({
      toolRegistry: new Map([
        [readFileServer("dup-server"), null],
        [readFileServer("dup-server"), null],
      ]),
    });
    await expect(executor.initialize()).rejects.toThrow(/Duplicate tool name/);
  });

  it("test_distinct_servers_coexist_when_namespaced", async () => {
    const executor = new ToolExecutor({
      toolRegistry: new Map([
        [readFileServer("server-a"), null],
        [readFileServer("server-b"), null],
      ]),
    });
    await executor.initialize();
    expect(new Set(executor.toolRegistry.keys())).toEqual(
      new Set(["server-a__read_file", "server-b__read_file"]),
    );
  });
});

describe("TestExecutorForwardsMetadata", () => {
  it("test_initialize_forwards_metadata_to_list_tools", async () => {
    const server = fakeServer("srv", ["search"]);
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize({ role: "admin" });
    expect(server.listTools).toHaveBeenLastCalledWith({ role: "admin" });
  });

  it("test_initialize_without_metadata_passes_none", async () => {
    const server = fakeServer("srv", ["search"]);
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();
    expect(server.listTools).toHaveBeenLastCalledWith(null);
  });

  it("test_refresh_registry_forwards_metadata", async () => {
    const server = fakeServer("srv", ["search"]);
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();
    await executor.refreshRegistry(new Map([[server, null]]), { role: "ops" });
    expect(server.listTools).toHaveBeenLastCalledWith({ role: "ops" });
  });

  it("test_metadata_reaches_a_filtering_server_through_executor", async () => {
    class AdminOnlyServer extends MCPServerFunction {
      override async listTools(metadata?: Record<string, unknown> | null): Promise<MCPTool[]> {
        const tools = await super.listTools(metadata);
        return metadata?.role === "admin" ? tools : [];
      }
    }
    const make = () =>
      new AdminOnlyServer("srv", [{ name: "echo", fn: () => "ok", description: "Echo" }]);

    const admin = new ToolExecutor({ toolRegistry: new Map([[make(), null]]) });
    await admin.initialize({ role: "admin" });
    expect(admin.toolRegistry.has("srv__echo")).toBe(true);

    const guest = new ToolExecutor({ toolRegistry: new Map([[make(), null]]) });
    await guest.initialize({ role: "guest" });
    expect(guest.toolRegistry.size).toBe(0);
  });
});

describe("TestContextVariableNamesAreValidated", () => {
  const config = (init: { captureFrom?: string[]; injectInto?: string[] } = {}) =>
    new ToolContextConfig({
      variables: [new ToolContextVariable({ name: "session_id", ...init })],
      autoCaptureCommon: false,
    });
  const server = (name: string, toolNames: string[], contextConfig: ToolContextConfig) =>
    new MCPServerFunction(
      name,
      toolNames.map((tn) => ({ name: tn, fn: () => "ok", description: `Tool ${tn}` })),
      { contextConfig },
    );
  const warningsOf = async (executor: ToolExecutor) => {
    const logs = captureLogs(["continuum.tools.executor"]);
    await executor.initialize();
    logs.stop();
    return logs.warnings();
  };
  const registry = (s: MCPServer) => new ToolExecutor({ toolRegistry: new Map([[s, null]]) });

  it("test_warns_when_capture_from_matches_no_tool", async () => {
    const s = server("srv", ["do_work"], config({ captureFrom: ["create_sesion"] }));
    expect((await warningsOf(registry(s))).some((m) => m.includes("create_sesion"))).toBe(true);
  });

  it("test_warns_when_inject_into_matches_no_tool", async () => {
    const s = server("srv", ["do_work"], config({ injectInto: ["do_wrok"] }));
    expect((await warningsOf(registry(s))).some((m) => m.includes("do_wrok"))).toBe(true);
  });

  it("test_no_warning_when_every_name_matches", async () => {
    const s = server(
      "srv",
      ["create_session", "do_work"],
      config({ captureFrom: ["create_session"], injectInto: ["do_work"] }),
    );
    expect(await warningsOf(registry(s))).toEqual([]);
  });

  it("test_none_means_all_tools_and_must_not_warn", async () => {
    const s = server("srv", ["do_work"], config());
    expect(await warningsOf(registry(s))).toEqual([]);
  });

  it("test_matches_the_raw_tool_name_not_the_namespaced_key", async () => {
    const s = server("srv", ["create_session"], config({ captureFrom: ["create_session"] }));
    const executor = registry(s);
    const warnings = await warningsOf(executor);
    expect(executor.toolRegistry.has("srv__create_session")).toBe(true);
    expect(warnings).toEqual([]);
  });
});
