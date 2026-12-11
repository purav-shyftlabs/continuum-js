// Ported from playground/gateway-local-shop/server_stdio.py: the shop over stdin/stdout.
// Spawned by MCPServerStdio as a subprocess:
//   new MCPServerStdio({ command: "node", args: ["src/server-stdio.ts"], cwd: "<path-to-local-shop>" })
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createShopServer } from "./shop.ts";

await createShopServer("local-shop-stdio", { queryRequired: true }).connect(
  new StdioServerTransport(),
);
