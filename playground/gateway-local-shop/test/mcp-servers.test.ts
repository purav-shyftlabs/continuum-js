// TS-only: the TS shop MCP servers against the real Python FastMCP ones. fixtures/mcp-servers.json
// is the Python servers' tools/list, resources, templates, tool results and resource reads
// (gen_fixtures.py). Tool names, descriptions and schemas must match exactly (digests and pins
// depend on them), and so must every result. Each transport is then exercised once for real.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { describe, expect, it } from "vitest";
import { createShopHttpServer } from "../src/server.ts";
import { createShopSseServer } from "../src/server-sse.ts";
import { _carts, createShopServer } from "../src/shop.ts";

type Dict = Record<string, unknown>;
interface PyServer {
  server_name: string;
  tools: Dict[];
  resources: Dict[];
  resource_templates: Dict[];
  calls: { tool: string; args: Dict; result: Dict }[];
  reads: { uri: string; result: Dict }[];
}
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/mcp-servers.json", import.meta.url), "utf8"),
) as Record<string, PyServer>;

const VARIANTS = [
  { py: "server", queryRequired: false, resources: true },
  { py: "server_sse", queryRequired: true, resources: false },
  { py: "server_stdio", queryRequired: true, resources: false },
];

async function connect(transport: Transport): Promise<Client> {
  const client = new Client({ name: "parity", version: "0" });
  await client.connect(transport);
  return client;
}

/** A checkout's order id comes from Python's salted hash(), so only its shape is compared. */
const maskOrder = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v).replace(/ORD-\d{5}/g, "ORD-#####"));

describe("MCP servers match the Python FastMCP servers", () => {
  for (const v of VARIANTS) {
    it(v.py, async () => {
      const py = fixture[v.py] as PyServer;
      const [a, b] = InMemoryTransport.createLinkedPair();
      const name = py.server_name;
      await createShopServer(name, v).connect(a);
      const client = await connect(b);
      _carts.clear();
      try {
        expect(client.getServerVersion()?.name).toBe(py.server_name);
        expect((await client.listTools()).tools).toEqual(py.tools);
        if (v.resources) {
          expect((await client.listResources()).resources).toEqual(py.resources);
          expect((await client.listResourceTemplates()).resourceTemplates).toEqual(
            py.resource_templates,
          );
        }
        for (const call of py.calls) {
          const result = await client.callTool({ name: call.tool, arguments: call.args });
          expect(maskOrder(result), `${call.tool} ${JSON.stringify(call.args)}`).toEqual(
            maskOrder(call.result),
          );
        }
        for (const read of py.reads) {
          expect(await client.readResource({ uri: read.uri }), read.uri).toEqual(read.result);
        }
      } finally {
        await client.close();
      }
    });
  }
});

describe("tools/list on the wire", () => {
  // The SDK client re-orders schema keys while parsing, so the raw JSON-RPC reply is compared:
  // byte-identical to FastMCP's, key order included.
  for (const v of VARIANTS) {
    it(v.py, async () => {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await createShopServer("x", v).connect(a);
      const reply = new Promise<Dict>((resolve) => {
        b.onmessage = (m) => resolve(m as Dict);
      });
      await b.start();
      await b.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const result = (await reply).result as Dict;
      expect(JSON.stringify(result.tools)).toBe(JSON.stringify((fixture[v.py] as PyServer).tools));
      await b.close();
    });
  }
});

describe("transports", () => {
  const listen = async (http: ReturnType<typeof createShopHttpServer>) => {
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  };
  const roundTrip = async (client: Client, expectedName: string) => {
    expect(client.getServerVersion()?.name).toBe(expectedName);
    expect((await client.listTools()).tools.map((t) => t.name)).toHaveLength(5);
    const res = (await client.callTool({
      name: "search_products",
      arguments: { query: "dog", animal: "dog" },
    })) as Dict;
    expect((res.content as Dict[]).length).toBeGreaterThan(0);
  };

  it("streamable HTTP (stateless) at /mcp", async () => {
    const http = createShopHttpServer();
    const base = await listen(http);
    const client = await connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    try {
      await roundTrip(client, "local-shop");
      expect((await client.listResources()).resources).toHaveLength(2);
    } finally {
      await client.close();
      http.closeAllConnections();
      await new Promise((r) => http.close(r));
    }
  });

  it("SSE at /sse", async () => {
    const http = createShopSseServer();
    const base = await listen(http);
    const client = await connect(new SSEClientTransport(new URL(`${base}/sse`)));
    try {
      await roundTrip(client, "local-shop-sse");
    } finally {
      await client.close();
      http.closeAllConnections();
      await new Promise((r) => http.close(r));
    }
  });

  it("stdio as `node src/server-stdio.ts`", async () => {
    // Node runs the .ts file with type stripping; @shyftlabs/continuum-* resolves to the built dist.
    const probe = spawn(process.execPath, [
      "-e",
      "process.exit(process.features.typescript ? 0 : 1)",
    ]);
    const typeStripping = await new Promise((r) => probe.on("exit", (code) => r(code === 0)));
    if (!typeStripping) return;
    const cwd = new URL("..", import.meta.url).pathname;
    const client = await connect(
      new StdioClientTransport({ command: process.execPath, args: ["src/server-stdio.ts"], cwd }),
    );
    try {
      await roundTrip(client, "local-shop-stdio");
    } finally {
      await client.close();
    }
  }, 30_000);
});
