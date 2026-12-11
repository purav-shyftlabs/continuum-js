// Ported from playground/gateway-local-shop/server_sse.py: the shop over HTTP+SSE.
// Run: `node src/server-sse.ts`. Exposes: http://localhost:8889/sse (messages at /messages/).
import { createServer, type Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createShopServer } from "./shop.ts";

/** An HTTP server with FastMCP's SSE routes: `GET /sse` opens a stream, `POST /messages/` feeds it. */
export function createShopSseServer(): HttpServer {
  const transports = new Map<string, SSEServerTransport>();
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/sse") {
      const transport = new SSEServerTransport("/messages/", res);
      transports.set(transport.sessionId, transport);
      res.on("close", () => transports.delete(transport.sessionId));
      await createShopServer("local-shop-sse", { queryRequired: true }).connect(transport);
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages/") {
      const transport = transports.get(url.searchParams.get("sessionId") ?? "");
      if (!transport) {
        res.writeHead(404).end("Could not find session");
        return;
      }
      await transport.handlePostMessage(req, res);
      return;
    }
    res.writeHead(404).end("Not Found");
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createShopSseServer().listen(8889, "0.0.0.0", () => {
    console.log("Local Shop SSE MCP server running at http://localhost:8889/sse");
  });
}
