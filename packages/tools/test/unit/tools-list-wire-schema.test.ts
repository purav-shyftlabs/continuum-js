// TS-only: Regression tests (live verification): tools/list schemas keep the server's key order, and a tool
// whose inputSchema has no "type" is listed (Python's Tool.inputSchema is a plain dict).

import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ExactSchemaTap, MCPServerStdio, type MCPTool, MCPUtil } from "../../src/index.js";
import { lenientToolsList } from "../../src/mcp/session-server.js";

// Schema entries in a random order, `type` anywhere (FastMCP puts it last).
const schemaEntries = fc
  .shuffledSubarray(
    [
      ["properties", { a: { type: "string" } }],
      ["required", ["a"]],
      ["title", "aArguments"],
      ["additionalProperties", false],
    ] as [string, unknown][],
    { minLength: 4 }, // every key, shuffled (the normaliser appends a missing "properties")
  )
  .chain((entries) =>
    fc.integer({ min: 0, max: entries.length }).map((i) => {
      const out = [...entries];
      out.splice(i, 0, ["type", "object"]);
      return out;
    }),
  );

const parseList = (schema: unknown, wire: string): MCPTool[] => {
  const r = (schema as typeof ListToolsResultSchema).safeParse(JSON.parse(wire));
  if (!r.success) throw r.error;
  return r.data.tools as unknown as MCPTool[];
};

describe("tools/list key order", () => {
  it("hands the LLM the schema in the server's key order", () => {
    fc.assert(
      fc.property(schemaEntries, (entries) => {
        const wire = JSON.stringify({
          tools: [{ name: "t", inputSchema: Object.fromEntries(entries) }],
        });
        const tools = parseList(ListToolsResultSchema, wire); // the SDK's parse reorders keys
        const tap = new ExactSchemaTap();
        tap.feed(JSON.stringify({ jsonrpc: "2.0", id: 1, result: JSON.parse(wire) }));
        tap.attach(tools);
        const params = MCPUtil.toFunctionTool(tools[0] as MCPTool, null).function.parameters;
        expect(Object.keys(params ?? {})).toEqual(entries.map(([k]) => k));
      }),
      { numRuns: 60 },
    );
  });
});

describe("lenientToolsList", () => {
  const fakeClient = () => ({
    request: async (req: { params?: unknown }, schema: unknown) =>
      parseList(schema, JSON.stringify((req.params as { wire: unknown }).wire)),
  });

  it("accepts a schema with no type and returns it unchanged; other schemas stay strict", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.constantFrom("$schema", "title", "description"), fc.string()),
        async (schema) => {
          const client = fakeClient();
          lenientToolsList(client, ListToolsResultSchema);
          const wire = { tools: [{ name: "t", inputSchema: schema }] };
          const tools = await client.request({ params: { wire } }, ListToolsResultSchema);
          expect(tools[0]?.inputSchema).toEqual(schema);
          // A wrong type is still rejected, as is any other request's schema.
          const bad = { tools: [{ name: "t", inputSchema: { ...schema, type: "string" } }] };
          await expect(
            client.request({ params: { wire: bad } }, ListToolsResultSchema),
          ).rejects.toThrow();
        },
      ),
      { numRuns: 30 },
    );
  });

  it("lists an untyped tool over stdio as Python does", async () => {
    // As @modelcontextprotocol/server-filesystem@2025.8.21 sends it: only a $schema, no type.
    const script = String.raw`
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "p", version: "1" } });
  else if (m.method === "tools/list") send(m.id, { tools: [
    { name: "echo", description: "Echo", inputSchema: { properties: { text: { title: "Text", type: "string" } }, required: ["text"], title: "echoArguments", type: "object" } },
    { name: "notype", description: "No type", inputSchema: { $schema: "http://json-schema.org/draft-07/schema#" } } ] });
});`;
    const server = new MCPServerStdio(
      { command: "node", args: ["-e", script] },
      { name: "p", clientSessionTimeoutSeconds: 20 },
    );
    await server.connect();
    try {
      const tools = await MCPUtil.getFunctionTools(server);
      // Python 2.1.0 (json.dumps of each ToolDefinition) against the same server.
      expect(tools.map((t) => pyJsonDumps(t))).toEqual([
        '{"type": "function", "function": {"name": "p__echo", "description": "Echo", "parameters": {"properties": {"text": {"title": "Text", "type": "string"}}, "required": ["text"], "title": "echoArguments", "type": "object"}}}',
        '{"type": "function", "function": {"name": "p__notype", "description": "No type", "parameters": {"$schema": "http://json-schema.org/draft-07/schema#", "type": "object", "properties": {}}}}',
      ]);
    } finally {
      await server.cleanup();
    }
  });
});
