// Ported from playground/gateway-local-shop/server.py (shared by server_sse.py and server_stdio.py):
// the fake pet shop, its tools and resources, served by the low-level MCP `Server`. The low-level
// API is used instead of `McpServer` so tools/list carries FastMCP's exact schemas (titles,
// defaults, `<tool>Arguments`), which tool digests and pins depend on.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { pyJsonDumps, pyReprStr, pyRound } from "@shyftlabs/continuum-core";

export interface Product {
  id: string;
  name: string;
  price: number;
  category: string;
  animal: string;
}

interface CartItem {
  product_id: string;
  name: string;
  price: number;
  quantity: number;
}

type Dict = Record<string, unknown>;

export const PRODUCTS: Product[] = [
  { id: "p1", name: "Dog Food (Dry) 5kg", price: 29.99, category: "food", animal: "dog" },
  { id: "p2", name: "Cat Food (Wet) 12-pack", price: 18.99, category: "food", animal: "cat" },
  { id: "p3", name: "Dog Leash (Nylon)", price: 12.99, category: "accessories", animal: "dog" },
  { id: "p4", name: "Cat Toy - Feather Wand", price: 8.99, category: "toys", animal: "cat" },
  { id: "p5", name: "Dog Toy - Tennis Ball 3-pack", price: 6.99, category: "toys", animal: "dog" },
  { id: "p6", name: "Pet Shampoo (All breeds)", price: 11.99, category: "grooming", animal: "all" },
  { id: "p7", name: "Cat Litter (Clumping) 10L", price: 15.99, category: "litter", animal: "cat" },
  {
    id: "p8",
    name: "Dog Collar (Adjustable)",
    price: 9.99,
    category: "accessories",
    animal: "dog",
  },
];

/** In-memory carts: `{session_id: [{product_id, name, price, quantity}]}`. */
export const _carts: Map<string, CartItem[]> = new Map();

const notFound = (productId: string): Dict => ({
  error: `Product ${pyReprStr(productId)} not found`,
});
const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** Full product catalogue. */
export function getCatalogue(): string {
  return pyJsonDumps(PRODUCTS);
}

/** All available categories and animal types. */
export function getCategories(): string {
  return pyJsonDumps({
    categories: sorted(PRODUCTS.map((p) => p.category)),
    animals: sorted(PRODUCTS.map((p) => p.animal)),
  });
}

/** Single product details by ID. */
export function getProductResource(productId: string): string {
  return pyJsonDumps(PRODUCTS.find((p) => p.id === productId) ?? notFound(productId));
}

/** Search for pet products. Filter by animal type (dog/cat/all) or category. */
export function searchProducts(query = "", animal = "", category = ""): Product[] {
  let results = PRODUCTS;
  const q = query.toLowerCase();
  if (q)
    results = results.filter((p) => p.name.toLowerCase().includes(q) || p.category.includes(q));
  if (animal) results = results.filter((p) => [animal.toLowerCase(), "all"].includes(p.animal));
  if (category) results = results.filter((p) => p.category === category.toLowerCase());
  return results.slice(0, 5);
}

/** Get details for a specific product by ID. */
export function getProduct(productId: string): Dict {
  return { ...(PRODUCTS.find((p) => p.id === productId) ?? notFound(productId)) };
}

/** Add a product to the cart for a given session. */
export function addToCart(sessionId: string, productId: string, quantity = 1): Dict {
  const product = PRODUCTS.find((p) => p.id === productId);
  if (!product) return notFound(productId);
  const cart = _carts.get(sessionId) ?? [];
  _carts.set(sessionId, cart);
  const item = cart.find((i) => i.product_id === productId);
  if (item) {
    item.quantity += quantity;
    return { message: `Updated quantity for ${product.name}`, cart_size: cart.length };
  }
  cart.push({ product_id: productId, name: product.name, price: product.price, quantity });
  return { message: `Added ${product.name} to cart`, cart_size: cart.length };
}

const cartTotal = (cart: CartItem[]): number =>
  pyRound(
    cart.reduce((sum, i) => sum + i.price * i.quantity, 0),
    2,
  );

/** View current cart contents and total for a session. */
export function viewCart(sessionId: string): Dict {
  const cart = _carts.get(sessionId) ?? [];
  if (cart.length === 0) return { items: [], total: 0.0, message: "Cart is empty" };
  return { items: cart, total: cartTotal(cart), item_count: cart.length };
}

/** Python's salted `hash()` differs per process, so any stable string hash serves. */
function orderNumber(sessionId: string): number {
  let h = 0;
  for (const ch of sessionId) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 100000;
  return h;
}

/** Complete checkout for the session cart. */
export function checkout(sessionId: string): Dict {
  const cart = _carts.get(sessionId) ?? [];
  if (cart.length === 0) return { error: "Cart is empty" };
  const orderId = `ORD-${String(orderNumber(sessionId)).padStart(5, "0")}`;
  const total = cartTotal(cart);
  _carts.set(sessionId, []);
  return {
    order_id: orderId,
    total,
    items_purchased: cart.length,
    message: `Order ${orderId} placed successfully!`,
  };
}

// ── MCP wire format (FastMCP) ───────────────────────────────────────────────

const str = (title: string, withDefault: boolean): Dict =>
  withDefault ? { default: "", title, type: "string" } : { title, type: "string" };
const sessionArg = { session_id: str("Session Id", false) };

/** FastMCP's tools/list for the shop; `queryRequired` is the SSE/stdio variant of search_products. */
export function toolListing(queryRequired: boolean): Dict[] {
  const args = (tool: string, properties: Dict, required: string[]): Dict => ({
    properties,
    ...(required.length ? { required } : {}),
    title: `${tool}Arguments`,
    type: "object",
  });
  return [
    {
      name: "search_products",
      description: "Search for pet products. Filter by animal type (dog/cat/all) or category.",
      inputSchema: args(
        "search_products",
        {
          query: str("Query", !queryRequired),
          animal: str("Animal", true),
          category: str("Category", true),
        },
        queryRequired ? ["query"] : [],
      ),
      outputSchema: {
        properties: {
          result: {
            items: { additionalProperties: true, type: "object" },
            title: "Result",
            type: "array",
          },
        },
        required: ["result"],
        title: "search_productsOutput",
        type: "object",
      },
    },
    {
      name: "get_product",
      description: "Get details for a specific product by ID.",
      inputSchema: args("get_product", { product_id: str("Product Id", false) }, ["product_id"]),
    },
    {
      name: "add_to_cart",
      description: "Add a product to the cart for a given session.",
      inputSchema: args(
        "add_to_cart",
        {
          ...sessionArg,
          product_id: str("Product Id", false),
          quantity: { default: 1, title: "Quantity", type: "integer" },
        },
        ["session_id", "product_id"],
      ),
    },
    {
      name: "view_cart",
      description: "View current cart contents and total for a session.",
      inputSchema: args("view_cart", sessionArg, ["session_id"]),
    },
    {
      name: "checkout",
      description: "Complete checkout for the session cart.",
      inputSchema: args("checkout", sessionArg, ["session_id"]),
    },
  ];
}

/** The tool names every shop server exposes. */
export const TOOL_NAMES: string[] = toolListing(false).map((t) => t.name as string);

const RESOURCES = [
  { name: "get_catalogue", uri: "shop://catalogue", description: "Full product catalogue." },
  {
    name: "get_categories",
    uri: "shop://categories",
    description: "All available categories and animal types.",
  },
].map((r) => ({ ...r, mimeType: "text/plain" }));

const TEMPLATES = [
  {
    name: "get_product_resource",
    uriTemplate: "shop://products/{product_id}",
    description: "Single product details by ID.",
    mimeType: "text/plain",
  },
];

// Python floats that FastMCP prints with a ".0" even when integral (e.g. an empty cart's 0.0).
const FLOAT_KEYS = new Set(["price", "total"]);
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

function arg(args: Dict, name: string, fallback?: string | number): unknown {
  const v = args[name];
  if (v !== undefined && v !== null) return v;
  if (fallback === undefined) throw new Error(`missing required argument ${name}`);
  return fallback;
}

function callTool(name: string, args: Dict): { content: Dict[]; structuredContent?: Dict } {
  const text = (v: unknown) => ({ type: "text", text: toolText(v) });
  const s = (n: string, d?: string) => String(arg(args, n, d));
  switch (name) {
    case "search_products": {
      const found = searchProducts(s("query", ""), s("animal", ""), s("category", ""));
      return { content: found.map(text), structuredContent: { result: found } };
    }
    case "get_product":
      return { content: [text(getProduct(s("product_id")))] };
    case "add_to_cart": {
      const qty = Number(arg(args, "quantity", 1));
      if (!Number.isInteger(qty)) throw new Error("quantity must be an integer");
      return { content: [text(addToCart(s("session_id"), s("product_id"), qty))] };
    }
    case "view_cart":
      return { content: [text(viewCart(s("session_id")))] };
    case "checkout":
      return { content: [text(checkout(s("session_id")))] };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** A shop MCP server named like the Python FastMCP one (`local-shop`, `local-shop-sse`, ...). */
export function createShopServer(
  name: string,
  { queryRequired = false, resources = false } = {},
): Server {
  const server = new Server(
    { name, version: "1.0.0" },
    { capabilities: { tools: {}, ...(resources ? { resources: {} } : {}) } },
  );
  const tools = toolListing(queryRequired);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }) as never);
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name: tool, arguments: args = {} } = req.params;
    try {
      if (queryRequired && tool === "search_products") arg(args, "query");
      return { ...callTool(tool, args), isError: false } as never;
    } catch (e) {
      const msg = `Error executing tool ${tool}: ${(e as Error).message}`;
      return { content: [{ type: "text", text: msg }], isError: true };
    }
  });
  if (resources) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: RESOURCES }));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
      resourceTemplates: TEMPLATES,
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
      const uri = req.params.uri;
      const id = uri.startsWith("shop://products/") ? uri.slice("shop://products/".length) : null;
      const text =
        uri === "shop://catalogue"
          ? getCatalogue()
          : uri === "shop://categories"
            ? getCategories()
            : id !== null
              ? getProductResource(id)
              : null;
      if (text === null) throw new Error(`Unknown resource: ${uri}`);
      return { contents: [{ uri, mimeType: "text/plain", text }] };
    });
  }
  return server;
}
