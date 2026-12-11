// Ported from tests/unit/test_mcp_client_integration.py @ continuum 2.1.0 (fa2f7de)
// The python functions' type hints become explicit JSON Schemas. TestMcpServersDeadField needs
// BaseAgent and AgentRunner: it.todo until 01-WP6 lands.
import { AccessPolicy, PolicyStore } from "@shyftlabs/continuum-core";
import type { ToolCall } from "@shyftlabs/continuum-llm";
import { describe, expect, it } from "vitest";
import {
  functionTool,
  MCPServerFunction,
  MCPToolError,
  ToolAccessDeniedError,
  ToolContextConfig,
  ToolContextVariable,
  ToolExecutor,
} from "../../src/index.js";

const obj = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
});

/** In-process MCP server with two simple tools. */
const makeServer = (name = "test-server") =>
  new MCPServerFunction(name, [
    functionTool((a) => `Hello, ${a.user}!`, {
      name: "greet",
      description: "Greet a user.",
      schema: obj({ user: { type: "string" } }),
    }),
    functionTool((a) => (a.a as number) + (a.b as number), {
      name: "add",
      description: "Add two integers.",
      schema: obj({ a: { type: "integer" }, b: { type: "integer" } }),
    }),
  ]);

async function makeExecutor(server: MCPServerFunction, namespaceTools = false) {
  const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]), namespaceTools });
  await executor.initialize();
  return executor;
}

const call = (id: string, name: string, args: unknown = {}): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

describe("TestToolExecution", () => {
  it("test_call_tool_returns_result", async () => {
    const executor = await makeExecutor(makeServer());
    const result = await executor.executeToolCall(call("tc-1", "greet", { user: "Alice" }));
    expect(result.content).toContain("Alice");
  });

  it("test_call_add_tool", async () => {
    const executor = await makeExecutor(makeServer());
    const result = await executor.executeToolCall(call("tc-2", "add", { a: 3, b: 4 }));
    expect(result.content).toContain("7");
  });

  it("test_unknown_tool_raises", async () => {
    const executor = await makeExecutor(makeServer());
    await expect(executor.executeToolCall(call("tc-3", "nonexistent"))).rejects.toBeInstanceOf(
      MCPToolError,
    );
  });
});

describe("TestGetToolDefinitions", () => {
  it("test_returns_correct_tool_names", async () => {
    const defs = (await makeExecutor(makeServer())).getToolDefinitions();
    expect(new Set(defs.map((d) => d.function.name))).toEqual(new Set(["greet", "add"]));
  });

  it("test_tool_has_description", async () => {
    const defs = (await makeExecutor(makeServer())).getToolDefinitions();
    expect(defs.find((d) => d.function.name === "greet")?.function.description).toBe(
      "Greet a user.",
    );
  });

  it("test_namespaced_names_match_registry_keys", async () => {
    const defs = (await makeExecutor(makeServer("my-server"), true)).getToolDefinitions();
    const names = new Set(defs.map((d) => d.function.name));
    expect(names.has("my-server__greet")).toBe(true);
    expect(names.has("my-server__add")).toBe(true);
  });

  it("test_namespaced_names_match_what_executor_can_route", async () => {
    const executor = await makeExecutor(makeServer("my-server"), true);
    for (const d of executor.getToolDefinitions()) {
      expect(executor.toolRegistry.has(d.function.name)).toBe(true);
    }
  });
});

describe("TestMcpServersDeadField", () => {
  it.todo("test_raises_on_run");
  it.todo("test_no_error_when_tool_executor_also_set");
});

describe("TestPolicyEnforcement", () => {
  it("test_deny_policy_blocks_mcp_tool", async () => {
    const executor = await makeExecutor(makeServer());
    const store = new PolicyStore();
    store.addPolicy(
      new AccessPolicy({
        name: "block-greet",
        subjects: ["agent-x"],
        resources: ["tool:greet"],
        effect: "deny",
      }),
    );
    await expect(
      executor.executeToolCall(call("tc-p1", "greet", { user: "Bob" }), {
        policyStore: store,
        subject: "agent-x",
      }),
    ).rejects.toBeInstanceOf(ToolAccessDeniedError);
  });

  it("test_allow_policy_passes_mcp_tool", async () => {
    const executor = await makeExecutor(makeServer());
    const store = new PolicyStore();
    store.addPolicy(
      new AccessPolicy({
        name: "allow-add",
        subjects: ["agent-x"],
        resources: ["tool:add"],
        effect: "allow",
      }),
    );
    const result = await executor.executeToolCall(call("tc-p2", "add", { a: 1, b: 2 }), {
      policyStore: store,
      subject: "agent-x",
    });
    expect(result.content).toContain("3");
  });
});

const sessionConfig = (variable: ConstructorParameters<typeof ToolContextVariable>[0]) =>
  new ToolContextConfig({
    variables: [new ToolContextVariable(variable)],
    autoCaptureCommon: false,
  });

describe("TestToolContextConfig", () => {
  it("test_capture_from_matches_raw_tool_name_not_registry_key", async () => {
    const config = sessionConfig({ name: "session_id", captureFrom: ["create_session"] });
    const server = new MCPServerFunction(
      "session-server",
      [
        functionTool(() => ({ session_id: "raw-name-match", status: "created" }), {
          name: "create_session",
          schema: obj({}),
        }),
      ],
      { contextConfig: config },
    );
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();
    expect(executor.toolRegistry.has("session-server__create_session")).toBe(true);
    await executor.executeToolCall(call("tc-raw", "session-server__create_session"));
    expect(executor.contextState.get(server.name, "session_id")).toBe("raw-name-match");
  });

  it("test_captures_session_id_from_tool_result", async () => {
    const config = sessionConfig({ name: "session_id", captureFrom: ["create_session"] });
    const server = new MCPServerFunction(
      "session-server",
      [
        functionTool(() => ({ session_id: "abc-123", status: "created" }), {
          name: "create_session",
          schema: obj({}),
        }),
      ],
      { contextConfig: config },
    );
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();
    await executor.executeToolCall(call("tc-s1", "session-server__create_session"));
    expect(executor.contextState.get(server.name, "session_id")).toBe("abc-123");
  });

  it("test_injects_captured_value_into_next_call", async () => {
    const received: Record<string, unknown> = {};
    const config = sessionConfig({
      name: "session_id",
      captureFrom: ["create_session"],
      injectInto: ["do_work"],
    });
    const server = new MCPServerFunction(
      "work-server",
      [
        functionTool(() => ({ session_id: "xyz-999" }), {
          name: "create_session",
          schema: obj({}),
        }),
        functionTool(
          (a) => {
            received.session_id = a.session_id;
            return `done with ${a.session_id}`;
          },
          { name: "do_work", schema: obj({ session_id: { type: "string" } }) },
        ),
      ],
      { contextConfig: config },
    );
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();
    await executor.executeToolCall(call("tc-w1", "work-server__create_session"));
    await executor.executeToolCall(call("tc-w2", "work-server__do_work"));
    expect(received.session_id).toBe("xyz-999");
  });
});

describe("TestGetToolDefinitionsBeforeInit", () => {
  it("test_raises_before_initialize", () => {
    const executor = new ToolExecutor({
      toolRegistry: new Map([[new MCPServerFunction("s", []), null]]),
    });
    expect(() => executor.getToolDefinitions()).toThrow(/initialize/);
    try {
      executor.getToolDefinitions();
    } catch (e) {
      expect((e as Error).name).toBe("RuntimeError");
    }
  });

  it("test_no_error_after_initialize", async () => {
    expect((await makeExecutor(makeServer())).getToolDefinitions()).toHaveLength(2);
  });

  it("test_no_error_when_no_registry_config", () => {
    expect(new ToolExecutor().getToolDefinitions()).toEqual([]);
  });
});
