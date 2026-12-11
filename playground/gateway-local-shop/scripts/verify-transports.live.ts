// Ported from playground/gateway-local-shop/verify_transports.py: check all 4 MCP transport types.
// For each transport: connect, discover tools, call search_products and add_to_cart, report.
// Prerequisites: `pnpm server` (StreamableHttp, :8888) and `pnpm server:sse` (SSE, :8889); the stdio
// server is spawned as `node src/server-stdio.ts`; the Function server is in-process.
// Run: node scripts/verify-transports.live.ts
import { fileURLToPath } from "node:url";
import { pyRound } from "@shyftlabs/continuum-core";
import {
  buildNamespacedToolName,
  functionTool,
  type MCPServer,
  MCPServerFunction,
  MCPServerSse,
  MCPServerStdio,
  MCPServerStreamableHttp,
  ToolExecutor,
} from "@shyftlabs/continuum-tools";
import { PRODUCTS, toolListing } from "../src/shop.ts";

const EXPECTED_TOOLS = ["search_products", "get_product", "add_to_cart", "view_cart", "checkout"];
const STDIO_SERVER_PATH = fileURLToPath(new URL("../src/server-stdio.ts", import.meta.url));

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});

async function verify(label: string, server: MCPServer): Promise<boolean> {
  console.log(`\n${"=".repeat(50)}\n  ${label}\n${"=".repeat(50)}`);
  try {
    await server.connect();
    const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
    await executor.initialize();

    // 1. Tool discovery. Names are "<server>__<tool>"; build them with the SDK's own function.
    const ns = (tool: string): string => buildNamespacedToolName(server.name, tool);
    const discovered = new Set(executor.getToolDefinitions().map((d) => d.function.name));
    const missing = EXPECTED_TOOLS.map(ns).filter((t) => !discovered.has(t));
    if (missing.length) {
      console.log(`  ✗ Missing tools: ${missing.join(", ")}`);
      return false;
    }
    console.log(`  ✓ Tools discovered: ${[...discovered].sort().join(", ")}`);

    // 2. Tool execution
    const result = await executor.executeToolCall(
      toolCall("verify-1", ns("search_products"), { query: "dog", animal: "dog" }),
    );
    const content = String(result.content ?? "");
    if (!content) {
      console.log("  ✗ search_products returned empty content");
      return false;
    }
    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      console.log(`  ✗ search_products returned no results: ${content}`);
      return false;
    }
    console.log(`  ✓ search_products returned ${parsed.length} result(s)`);

    // 3. Cart tool execution
    const cart = await executor.executeToolCall(
      toolCall("verify-2", ns("add_to_cart"), {
        session_id: "verify-session",
        product_id: "p5",
        quantity: 1,
      }),
    );
    const cartData = JSON.parse(String(cart.content));
    if ("error" in cartData) {
      console.log(`  ✗ add_to_cart failed: ${cartData.error}`);
      return false;
    }
    console.log(`  ✓ add_to_cart succeeded: ${cartData.message ?? ""}`);
    console.log("  PASS");
    return true;
  } catch (e) {
    console.log(`  ✗ Error: ${(e as Error).name}: ${(e as Error).message}`);
    console.log("  FAIL");
    return false;
  } finally {
    await server.cleanup().catch(() => {});
  }
}

/** In-process server: the same shop logic as plain functions (5 products, as in Python). */
function makeFunctionServer(): MCPServerFunction {
  type Args = Record<string, string | number | undefined>;
  const carts = new Map<
    string,
    { product_id: string; name: string; price: number; quantity: number }[]
  >();
  const products = PRODUCTS.slice(0, 5);
  const find = (id: unknown) => products.find((p) => p.id === id);
  const notFound = (id: unknown) => ({ error: `Product '${id}' not found` });
  const schemas = Object.fromEntries(toolListing(true).map((t) => [t.name, t.inputSchema]));
  const fns: Record<string, (a: Args) => unknown> = {
    search_products: ({ query = "", animal = "" }) =>
      products
        .filter((p) => !query || p.name.toLowerCase().includes(String(query).toLowerCase()))
        .filter((p) => !animal || [String(animal).toLowerCase(), "all"].includes(p.animal))
        .slice(0, 5),
    get_product: ({ product_id }) => find(product_id) ?? notFound(product_id),
    add_to_cart: ({ session_id = "", product_id, quantity = 1 }) => {
      const p = find(product_id);
      if (!p) return notFound(product_id);
      const cart = carts.get(String(session_id)) ?? [];
      carts.set(String(session_id), cart);
      cart.push({ product_id: p.id, name: p.name, price: p.price, quantity: Number(quantity) });
      return { message: `Added ${p.name} to cart`, cart_size: cart.length };
    },
    view_cart: ({ session_id = "" }) => {
      const cart = carts.get(String(session_id)) ?? [];
      const total = pyRound(
        cart.reduce((s, i) => s + i.price * i.quantity, 0),
        2,
      );
      return { items: cart, total, item_count: cart.length };
    },
    checkout: ({ session_id = "" }) => {
      const cart = carts.get(String(session_id)) ?? [];
      if (!cart.length) return { error: "Cart is empty" };
      const total = pyRound(
        cart.reduce((s, i) => s + i.price * i.quantity, 0),
        2,
      );
      carts.set(String(session_id), []);
      return { order_id: "ORD-00001", total, message: "Order placed!" };
    },
  };
  const descriptions = Object.fromEntries(toolListing(true).map((t) => [t.name, t.description]));
  return new MCPServerFunction(
    "local-shop-function",
    Object.entries(fns).map(([name, fn]) =>
      functionTool((a) => fn(a as Args), {
        name,
        description: String(descriptions[name]),
        schema: schemas[name] as Record<string, unknown>,
      }),
    ),
  );
}

console.log("Verifying all 4 MCP transport types for local-shop\n");
const results: Record<string, boolean> = {};
results.MCPServerFunction = await verify("MCPServerFunction (in-process)", makeFunctionServer());
results.MCPServerStreamableHttp = await verify(
  "MCPServerStreamableHttp → http://localhost:8888/mcp",
  new MCPServerStreamableHttp(
    { url: "http://localhost:8888/mcp" },
    { name: "shop", clientSessionTimeoutSeconds: 5, validateOnConnect: true },
  ),
);
results.MCPServerSse = await verify(
  "MCPServerSse → http://localhost:8889/sse",
  new MCPServerSse(
    { url: "http://localhost:8889/sse", timeout: 5 },
    { name: "shop", clientSessionTimeoutSeconds: 5, validateOnConnect: true },
  ),
);
results.MCPServerStdio = await verify(
  "MCPServerStdio → node server-stdio.ts",
  new MCPServerStdio(
    { command: process.execPath, args: [STDIO_SERVER_PATH] },
    { name: "shop", clientSessionTimeoutSeconds: 10, validateOnConnect: true },
  ),
);

console.log(`\n${"=".repeat(50)}\n  SUMMARY\n${"=".repeat(50)}`);
for (const [transport, passed] of Object.entries(results)) {
  console.log(`  ${passed ? "PASS" : "FAIL"}  ${transport}`);
}
const total = Object.values(results).filter(Boolean).length;
const count = Object.keys(results).length;
console.log(`\n  ${total}/${count} transport types verified`);
if (total < count) {
  console.log("\n  NOTE: HTTP/SSE/Stdio failures may mean the server isn't running.");
  console.log("  Start servers first:");
  console.log("    pnpm server         # StreamableHttp on port 8888");
  console.log("    pnpm server:sse     # SSE on port 8889");
  console.log("  Stdio spawns automatically — no manual start needed.");
}
