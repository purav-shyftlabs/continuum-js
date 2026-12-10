// Ported from tests/unit/tools/test_mcp_resources.py @ continuum 2.1.0 (fa2f7de)
// TestMCPServerFunctionResourceStubs (04-WP2); the session-server classes port with 04-WP3.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { functionTool, MCPServerFunction } from "../../src/index.js";

describe("TestMCPServerFunctionResourceStubs", () => {
  it("test_list_resources_returns_empty_list", async () => {
    expect(await new MCPServerFunction("math", []).listResources()).toEqual([]);
  });

  it("test_read_resource_returns_empty_string", async () => {
    expect(await new MCPServerFunction("math", []).readResource("shop://catalogue")).toBe("");
  });

  it("test_list_resources_does_not_raise", async () => {
    const add = functionTool(({ a, b }) => (a as number) + (b as number), {
      name: "add",
      description: "Add.",
      schema: z.object({ a: z.number().int(), b: z.number().int() }),
    });
    expect(Array.isArray(await new MCPServerFunction("calc", [add]).listResources())).toBe(true);
  });

  it("test_read_resource_any_uri_returns_empty", async () => {
    const server = new MCPServerFunction("x", []);
    expect(await server.readResource("file:///etc/hosts")).toBe("");
    expect(await server.readResource("shop://products/p1")).toBe("");
  });
});
