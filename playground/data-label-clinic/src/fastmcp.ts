// TS-only: the FastMCP wire format both clinic MCP servers share (server.py, pharmacy_server.py).
// The low-level MCP `Server` is used instead of `McpServer` so tools/list carries FastMCP's exact
// schemas (titles, defaults, `<function>Arguments`): tool digests and pins depend on them, so a
// Python-approved pin file must accept the TS server and the reverse.
import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { pyJsonDumps, pyReprStr } from "@shyftlabs/continuum-core";

export type Dict = Record<string, unknown>;

/** One FastMCP tool: what tools/list serves, plus the function tools/call runs. */
export interface FastMcpTool {
  name: string;
  description: string;
  inputSchema: Dict;
  fn: (args: Dict) => Dict;
}

/** A pydantic string field (`{"title": ..., "type": "string"}`, with an optional default). */
export const strField = (title: string, extra: Dict = {}): Dict => ({
  ...extra,
  title,
  type: "string",
});

/** FastMCP's `<function>Arguments` model schema. */
export function argsSchema(fnName: string, properties: Dict, required: string[]): Dict {
  return {
    properties,
    ...(required.length ? { required } : {}),
    title: `${fnName}Arguments`,
    type: "object",
  };
}

/** A required string argument; FastMCP validates with pydantic before the function runs. */
export function strArg(args: Dict, name: string, fallback?: string): string {
  const v = args[name] ?? fallback;
  if (typeof v !== "string") {
    throw new Error(`${name}: Input should be a valid string, got ${pyReprStr(String(v))}`);
  }
  return v;
}

/** pydantic `to_json(value, indent=2)`, as FastMCP renders a dict tool result. */
export const toolText = (value: unknown): string =>
  pyJsonDumps(value, { indent: 2, ensureAscii: false });

/** A low-level MCP server named like the FastMCP one, serving `tools` exactly. */
export function createFastMcpServer(name: string, tools: FastMcpTool[]): Server {
  const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
  const listing = tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listing }) as never);
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name: tool, arguments: args = {} } = req.params;
    const found = tools.find((t) => t.name === tool);
    if (!found)
      return { content: [{ type: "text", text: `Unknown tool: ${tool}` }], isError: true };
    try {
      return { content: [{ type: "text", text: toolText(found.fn(args)) }], isError: false };
    } catch (e) {
      const text = `Error executing tool ${tool}: ${(e as Error).message}`;
      return { content: [{ type: "text", text }], isError: true };
    }
  });
  return server;
}

/** Rejects a request before MCP sees it (the pharmacy's bearer token); null lets it through. */
export type Guard = (req: IncomingMessage) => { status: number; body: Dict } | null;

/** Streamable HTTP at `/mcp`, stateless: a fresh MCP server and transport per request. */
export function streamableHttpApp(make: () => Server, guard: Guard | null = null): HttpServer {
  return createServer(async (req, res) => {
    const refused = guard?.(req);
    if (refused) {
      res.writeHead(refused.status, { "content-type": "application/json" });
      res.end(JSON.stringify(refused.body));
      return;
    }
    if (new URL(req.url ?? "/", "http://x").pathname !== "/mcp") {
      res.writeHead(404).end("Not Found");
      return;
    }
    const mcp = make();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500).end(String(e));
    }
  });
}

/** FastMCP's SSE routes: `GET /sse` opens a stream, `POST /messages/` feeds it. */
export function sseApp(make: () => Server, guard: Guard | null = null): HttpServer {
  const transports = new Map<string, SSEServerTransport>();
  return createServer(async (req, res) => {
    const refused = guard?.(req);
    if (refused) {
      res.writeHead(refused.status, { "content-type": "application/json" });
      res.end(JSON.stringify(refused.body));
      return;
    }
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/sse") {
      const transport = new SSEServerTransport("/messages/", res);
      transports.set(transport.sessionId, transport);
      res.on("close", () => transports.delete(transport.sessionId));
      await make().connect(transport);
      return;
    }
    const transport = transports.get(url.searchParams.get("sessionId") ?? "");
    if (req.method === "POST" && url.pathname === "/messages/" && transport) {
      await transport.handlePostMessage(req, res);
      return;
    }
    res.writeHead(404).end("Not Found");
  });
}
