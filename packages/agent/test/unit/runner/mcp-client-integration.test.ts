// Ported from tests/unit/test_mcp_client_integration.py @ continuum 2.1.0 (fa2f7de)
// TestMcpServersDeadField: the runner rejects an agent with mcp_servers but no tool_executor. The
// other classes are ported in packages/tools/test/unit/tool-executor-client-integration.test.ts.
import { functionTool, MCPServerFunction, ToolExecutor } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentConfigurationError, BaseAgent } from "../../../src/index.js";
import { agentName, makeRunner, runs } from "./runner-fakes.js";

const makeServer = (name = "test-server") =>
  new MCPServerFunction(name, [
    functionTool((a) => `Hello, ${a.user}!`, {
      name: "greet",
      description: "Greet a user.",
      schema: { type: "object", properties: { user: { type: "string" } }, required: ["user"] },
    }),
  ]);

describe("TestMcpServersDeadField", () => {
  it("test_raises_on_run", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, async (name) => {
        const agent = new BaseAgent({ name, mcpServers: [new MCPServerFunction("s", [])] });
        const err = await makeRunner()
          .run(agent, "hello")
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AgentConfigurationError);
        expect(String(err)).toContain("mcp_servers");
        expect(String(err)).toContain("tool_executor");
      }),
      runs,
    );
  });

  it("test_no_error_when_tool_executor_also_set", async () => {
    const server = makeServer();
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();
    const agent = new BaseAgent({
      name: "good-agent",
      mcpServers: [server],
      toolExecutor: executor,
      tools: executor.getToolDefinitions(),
    });
    const err = await makeRunner()
      .run(agent, "hello")
      .then(() => null)
      .catch((e: unknown) => e);
    // Other errors (the LLM is a fake) are acceptable; a mcp_servers configuration error is not.
    if (err instanceof AgentConfigurationError) expect(String(err)).not.toContain("mcp_servers");
  });
});
