// Ported from playground/gateway-local-shop/server.py: the local fake shop MCP server.
// Run standalone: `pnpm server` (streamable HTTP at http://localhost:8888/mcp).
// Exposes tools: search_products, get_product, add_to_cart, view_cart, checkout
// Exposes resources: shop://catalogue, shop://categories, shop://products/{product_id}
import { createServer, type Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createShopServer } from "./shop.ts";

export {
  addToCart,
  checkout,
  getCatalogue,
  getCategories,
  getProduct,
  getProductResource,
  PRODUCTS,
  searchProducts,
  TOOL_NAMES,
  viewCart,
} from "./shop.ts";

/** An HTTP server answering MCP at `/mcp`, stateless: a fresh MCP server and transport per request. */
export function createShopHttpServer(): HttpServer {
  return createServer(async (req, res) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/mcp") {
      res.writeHead(404).end("Not Found");
      return;
    }
    const mcp = createShopServer("local-shop", { resources: true });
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
  createShopHttpServer().listen(8888, "0.0.0.0", () => {
    console.log("Local Shop MCP server running at http://localhost:8888/mcp");
  });
}
