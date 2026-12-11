// Ported from playground/gateway-multi-agent-shop/server.py: the gateway multi-agent shop MCP server
// (same products as multi-agent-shop), port 8890.
// Run standalone: `pnpm server` (streamable HTTP at http://localhost:8890/mcp).
// Tools: search_products, get_product, add_to_cart, view_cart, checkout, plus the large-payload
// fetch_inventory, read, write and fetch_order_logs.
import { createServer, type Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createShopServer } from "./mcp.ts";

export const PORT = 8890;

/** An HTTP server answering MCP at `/mcp`, stateless (as FastMCP's streamable_http_app). */
export function createShopHttpServer(): HttpServer {
  return createServer(async (req, res) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/mcp") {
      res.writeHead(404).end("Not Found");
      return;
    }
    const mcp = createShopServer();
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createShopHttpServer().listen(PORT, "0.0.0.0", () => {
    console.log("Gateway Workflow Shop MCP server running at http://localhost:8890/mcp");
  });
}
