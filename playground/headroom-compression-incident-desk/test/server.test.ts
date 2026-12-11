// TS-only: the incident desk has no Python pytest file. The MCP server is checked against the real
// Python FastMCP server's listing and tool results (test/fixtures/python.json, from
// gen_fixtures.py), through a real MCP client over streamable HTTP.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generateFailedOrders, SERVICE_YAML } from "../src/data.ts";
import { applyConfigEdit, createMcpApp, SERVER_NAME, TOOLS } from "../src/server.ts";
import python from "./fixtures/python.json" with { type: "json" };

async function connect(): Promise<Client> {
  const app = createMcpApp();
  const transport = new StreamableHTTPClientTransport(new URL("http://incident.test/mcp"), {
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  return client;
}

describe("MCP server parity with server.py", () => {
  it("server name and tool listing are byte-identical", async () => {
    expect(SERVER_NAME).toBe(python.mcp.server_name);
    expect(JSON.stringify(TOOLS)).toBe(JSON.stringify(python.mcp.tools));
    const client = await connect();
    expect((await client.listTools()).tools).toEqual(python.mcp.tools);
    await client.close();
  });

  it("deterministic tool results match, in order (read/write share one file)", async () => {
    const client = await connect();
    for (const { tool, args, result } of python.mcp.calls) {
      const got = await client.callTool({ name: tool, arguments: args });
      expect({ tool, args, result: got }).toEqual({ tool, args, result });
    }
    await client.close();
  });

  it("query_orders_db returns the 43 generated rows as indented JSON", async () => {
    const client = await connect();
    const got = (await client.callTool({ name: "query_orders_db", arguments: {} })) as {
      content: Array<{ text: string }>;
    };
    const rows = generateFailedOrders();
    const text = got.content[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ count: rows.length, status_filter: "failed", orders: rows });
    expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2));
    await client.close();
  });
});

describe("applyConfigEdit keeps read→write→read consistent", () => {
  it("any pool_max_size written is what a re-read shows, the rest unchanged", () => {
    fc.assert(
      fc.property(fc.nat({ max: 100_000 }), fc.string({ maxLength: 20 }), (n, noise) => {
        const out = applyConfigEdit(
          SERVICE_YAML,
          `${noise.replace(/pool_max_size/g, "")}\npool_max_size: ${n}`,
        );
        expect(out).toBe(SERVICE_YAML.replace("pool_max_size: 20", `pool_max_size: ${n}`));
      }),
    );
  });

  it("an unrecognisable edit leaves the file as-is", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (s) => {
        fc.pre(
          !/pool_max_size\s*:\s*\d/.test(s) && !(s.includes("service:") && s.includes("database:")),
        );
        expect(applyConfigEdit(SERVICE_YAML, s)).toBe(SERVICE_YAML);
      }),
    );
  });
});
