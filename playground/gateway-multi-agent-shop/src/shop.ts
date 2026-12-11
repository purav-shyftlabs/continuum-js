// Ported from playground/gateway-multi-agent-shop/server.py: the pet shop behind the MCP server
// (same products as multi-agent-shop) and its tools, including the large-payload tools Headroom
// compresses (fetch_inventory, read/write of a big config, fetch_order_logs).
import { pyFloatRepr, pyReprStr, pyRound } from "@shyftlabs/continuum-core";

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

const carts = new Map<string, CartItem[]>();
const notFound = (productId: string): Dict => ({
  error: `Product ${pyReprStr(productId)} not found`,
});
const forAnimal = (p: { animal: string }, animal: string): boolean =>
  [animal.toLowerCase(), "all"].includes(p.animal);

/** Search for pet products. Filter by animal (dog/cat/all) or category. */
export function searchProducts(
  query: string | null = null,
  animal: string | null = null,
  category: string | null = null,
): Product[] {
  let results = PRODUCTS;
  const q = (query || "").toLowerCase();
  if (q)
    results = results.filter((p) => p.name.toLowerCase().includes(q) || p.category.includes(q));
  if (animal) results = results.filter((p) => forAnimal(p, animal));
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
  const cart = carts.get(sessionId) ?? [];
  carts.set(sessionId, cart);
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
  const cart = carts.get(sessionId) ?? [];
  if (cart.length === 0) return { items: [], total: 0.0, message: "Cart is empty" };
  return { items: cart, total: cartTotal(cart), item_count: cart.length };
}

const WAREHOUSES = ["us-east-1", "us-west-2", "eu-central-1", "ap-south-1"];
const SUPPLIERS = [
  "Acme Pet Supply",
  "Global Kibble Co",
  "PawParts Ltd",
  "Whisker & Co",
  "FetchWorks",
];
const pad2 = (n: number): string => String(n).padStart(2, "0");
const at = <T>(list: T[], i: number): T => list[i % list.length] as T;

/**
 * Return the FULL warehouse inventory: every SKU with stock levels, supplier, warehouse, rating
 * and a description. Hundreds of rows: use this for a full catalog audit or stock report (NOT for
 * a normal product search).
 */
export function fetchInventory(animal: string | null = null): Dict[] {
  const rows: Dict[] = [];
  for (let i = 0; i < 200; i++) {
    const base = at(PRODUCTS, i);
    if (animal && !forAnimal(base, animal)) continue;
    rows.push({
      sku: `SKU-${10000 + i}`,
      product_id: base.id,
      name: base.name,
      price: pyRound(base.price * (1 + (i % 7) * 0.01), 2),
      category: base.category,
      animal: base.animal,
      stock_qty: 5 + ((i * 13) % 480),
      warehouse: at(WAREHOUSES, i),
      supplier: at(SUPPLIERS, i),
      rating: pyRound(3.0 + (i % 20) * 0.1, 1),
      last_restock: `2026-${pad2(1 + (i % 12))}-${pad2(1 + (i % 28))}`,
      description:
        `Batch ${String(i).padStart(3, "0")} of ${base.name} — ${base.category} line for ` +
        `${base.animal} owners. Quality-checked, shelf-stable, ` +
        `restocked from ${at(SUPPLIERS, i)}.`,
    });
  }
  return rows;
}

// A large service config so a read→write cycle makes the stale read worth crushing to a CCR marker
// (the only shape that issues a retrieve ticket).
const SERVICE_CONFIG = `shop-service config v3\n${Array.from({ length: 25 }, (_, i) =>
  [
    `service_${String(i).padStart(3, "0")}:`,
    `  replicas: ${2 + (i % 5)}`,
    `  pool_max_size: ${10 + (i % 40)}`,
    `  timeout_ms: ${500 + i * 11}`,
    `  region: us-east-${i % 4}`,
    `  cache_ttl_s: ${30 + (i % 300)}`,
    `  max_conns: ${50 + (i % 450)}`,
    `  feature_flags: [flag_${i % 9}, flag_${(i + 3) % 9}]`,
  ].join("\n"),
).join("\n")}`;
const configStore = new Map<string, string>([["service.yaml", SERVICE_CONFIG]]);

/**
 * Read a config file (large YAML with every service's pool sizes, timeouts, regions, and feature
 * flags). Use path='service.yaml'.
 */
export function read(path = "service.yaml"): string {
  return configStore.get(path) ?? `# ${path} not found`;
}

/** Overwrite a config file with new content. */
export function write(path: string, content: string): string {
  configStore.set(path, content);
  // Python len() counts code points.
  return `Wrote ${[...content].length} bytes to ${path}. Change applied.`;
}

const LOG_LEVELS = ["INFO", "INFO", "INFO", "INFO", "WARN", "ERROR"];
const ORDER_EVENTS = [
  "order.created",
  "order.paid",
  "order.shipped",
  "cart.updated",
  "payment.authorized",
  "inventory.reserved",
];

/**
 * Return the raw order-service event log (hundreds of lines) for the last period. Use this to
 * investigate recent order activity, anomalies, or errors. Returns plain log lines, not structured
 * products.
 */
export function fetchOrderLogs(limit = 300): string {
  const n = Math.max(1, Math.min(limit, 1000));
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(
      `2026-07-${pad2(1 + (i % 12))}T${pad2(i % 24)}:${pad2(i % 60)}:${pad2((i * 7) % 60)}Z ` +
        `${at(LOG_LEVELS, i)} order-svc ` +
        `event=${at(ORDER_EVENTS, i)} order_id=ORD-${50000 + i} ` +
        `user=u${1000 + (i % 400)} amount_usd=${pyFloatRepr(pyRound(5 + ((i * 3.7) % 295), 2))} ` +
        `items=${1 + (i % 6)} status=${i % 11 ? "ok" : "retry"} ` +
        `latency_ms=${20 + ((i * 13) % 600)}`,
    );
  }
  return lines.join("\n");
}

/** Python's salted `hash()` differs per process, so any stable string hash serves. */
function orderNumber(sessionId: string): number {
  let h = 0;
  for (const ch of sessionId) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 100000;
  return h;
}

/** Complete checkout for the session cart. */
export function checkout(sessionId: string): Dict {
  const cart = carts.get(sessionId) ?? [];
  if (cart.length === 0) return { error: "Cart is empty" };
  const orderId = `ORD-${String(orderNumber(sessionId)).padStart(5, "0")}`;
  const total = cartTotal(cart);
  carts.set(sessionId, []);
  return {
    order_id: orderId,
    total,
    items_purchased: cart.length,
    message: `Order ${orderId} placed successfully!`,
  };
}
