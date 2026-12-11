// Ported from playground/gateway-multi-agent-shop/server.py: the FastMCP wire format of the shop
// (`gateway-workflow-shop`). The low-level MCP `Server` is used instead of `McpServer` so tools/list
// carries FastMCP's exact schemas (titles, defaults, `<tool>Arguments`, output schemas), which tool
// digests and pins depend on.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import {
  addToCart,
  checkout,
  fetchInventory,
  fetchOrderLogs,
  getProduct,
  read,
  searchProducts,
  viewCart,
  write,
} from "./shop.ts";

type Dict = Record<string, unknown>;

export const SERVER_NAME = "gateway-workflow-shop";

const str = (title: string): Dict => ({ title, type: "string" });
const optStr = (title: string): Dict => ({
  anyOf: [{ type: "string" }, { type: "null" }],
  default: null,
  title,
});
const args = (tool: string, properties: Dict, required: string[] = []): Dict => ({
  properties,
  ...(required.length ? { required } : {}),
  title: `${tool}Arguments`,
  type: "object",
});
const output = (tool: string, result: Dict): Dict => ({
  properties: { result },
  required: ["result"],
  title: `${tool}Output`,
  type: "object",
});
const listOutput = (tool: string): Dict =>
  output(tool, {
    items: { additionalProperties: true, type: "object" },
    title: "Result",
    type: "array",
  });
const strOutput = (tool: string): Dict => output(tool, { title: "Result", type: "string" });
const session = { session_id: str("Session Id") };

/** FastMCP's tools/list for the shop (descriptions are the Python docstrings, cleaned). */
export const TOOLS: Dict[] = [
  {
    name: "search_products",
    description: "Search for pet products. Filter by animal (dog/cat/all) or category.",
    inputSchema: args("search_products", {
      query: optStr("Query"),
      animal: optStr("Animal"),
      category: optStr("Category"),
    }),
    outputSchema: listOutput("search_products"),
  },
  {
    name: "get_product",
    description: "Get details for a specific product by ID.",
    inputSchema: args("get_product", { product_id: str("Product Id") }, ["product_id"]),
  },
  {
    name: "add_to_cart",
    description: "Add a product to the cart for a given session.",
    inputSchema: args(
      "add_to_cart",
      {
        ...session,
        product_id: str("Product Id"),
        quantity: { default: 1, title: "Quantity", type: "integer" },
      },
      ["session_id", "product_id"],
    ),
  },
  {
    name: "view_cart",
    description: "View current cart contents and total for a session.",
    inputSchema: args("view_cart", session, ["session_id"]),
  },
  {
    name: "fetch_inventory",
    description:
      "Return the FULL warehouse inventory: every SKU with stock levels, supplier,\n" +
      "warehouse, rating and a description. Hundreds of rows — use this for a full\n" +
      "catalog audit or stock report (NOT for a normal product search).",
    inputSchema: args("fetch_inventory", { animal: optStr("Animal") }),
    outputSchema: listOutput("fetch_inventory"),
  },
  {
    name: "read",
    description:
      "Read a config file (large YAML with every service's pool sizes, timeouts,\n" +
      "regions, and feature flags). Use path='service.yaml'.",
    inputSchema: args("read", { path: { default: "service.yaml", title: "Path", type: "string" } }),
    outputSchema: strOutput("read"),
  },
  {
    name: "write",
    description: "Overwrite a config file with new content.",
    inputSchema: args("write", { path: str("Path"), content: str("Content") }, ["path", "content"]),
    outputSchema: strOutput("write"),
  },
  {
    name: "fetch_order_logs",
    description:
      "Return the raw order-service event log (hundreds of lines) for the last\n" +
      "period. Use this to investigate recent order activity, anomalies, or errors.\n" +
      "Returns plain log lines, not structured products.",
    inputSchema: args("fetch_order_logs", {
      limit: { default: 300, title: "Limit", type: "integer" },
    }),
    outputSchema: strOutput("fetch_order_logs"),
  },
  {
    name: "checkout",
    description: "Complete checkout for the session cart.",
    inputSchema: args("checkout", session, ["session_id"]),
  },
];

// Python floats that FastMCP prints with a ".0" even when integral (3.0, an empty cart's 0.0).
const FLOAT_KEYS = new Set(["price", "total", "rating"]);
const FLOAT_MARK = "\u0001f:";

/** pydantic `to_json(value, indent=2)`, as FastMCP renders a tool result. */
export function toolText(value: unknown): string {
  const marked = JSON.parse(JSON.stringify(value), (k, v) =>
    FLOAT_KEYS.has(k) && typeof v === "number" ? `${FLOAT_MARK}${v}` : v,
  );
  return pyJsonDumps(marked, { indent: 2, ensureAscii: false }).replace(
    /"\\u0001f:([^"]+)"/g,
    (_m, n: string) => (Number.isInteger(Number(n)) ? `${n}.0` : n),
  );
}

function arg(a: Dict, name: string, fallback?: unknown): unknown {
  const v = a[name];
  if (v !== undefined) return v;
  if (fallback === undefined) throw new Error(`missing required argument ${name}`);
  return fallback;
}
const s = (a: Dict, n: string): string => String(arg(a, n));
const optS = (a: Dict, n: string): string | null => {
  const v = arg(a, n, null);
  return v === null ? null : String(v);
};
function int(a: Dict, n: string, fallback: number): number {
  const v = Number(arg(a, n, fallback));
  if (!Number.isInteger(v)) throw new Error(`${n} must be an integer`);
  return v;
}

type Result = { content: Dict[]; structuredContent?: Dict };
const text = (v: unknown): Dict => ({ type: "text", text: toolText(v) });
const list = (rows: unknown[]): Result => ({
  content: rows.map(text),
  structuredContent: { result: rows },
});
const plain = (v: string): Result => ({
  content: [{ type: "text", text: v }],
  structuredContent: { result: v },
});

/** Run one tool the way FastMCP returns it: lists and strings also as structured content. */
export function callTool(name: string, a: Dict): Result {
  switch (name) {
    case "search_products":
      return list(searchProducts(optS(a, "query"), optS(a, "animal"), optS(a, "category")));
    case "get_product":
      return { content: [text(getProduct(s(a, "product_id")))] };
    case "add_to_cart":
      return {
        content: [text(addToCart(s(a, "session_id"), s(a, "product_id"), int(a, "quantity", 1)))],
      };
    case "view_cart":
      return { content: [text(viewCart(s(a, "session_id")))] };
    case "fetch_inventory":
      return list(fetchInventory(optS(a, "animal")));
    case "read":
      return plain(read(String(arg(a, "path", "service.yaml"))));
    case "write":
      return plain(write(s(a, "path"), s(a, "content")));
    case "fetch_order_logs":
      return plain(fetchOrderLogs(int(a, "limit", 300)));
    case "checkout":
      return { content: [text(checkout(s(a, "session_id")))] };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** The shop as an MCP server named like the Python FastMCP one. */
export function createShopServer(): Server {
  const server = new Server(
    { name: SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }) as never);
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: a = {} } = req.params;
    try {
      return { ...callTool(name, a), isError: false } as never;
    } catch (e) {
      const msg = `Error executing tool ${name}: ${(e as Error).message}`;
      return { content: [{ type: "text", text: msg }], isError: true };
    }
  });
  return server;
}
