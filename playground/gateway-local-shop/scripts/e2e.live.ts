// Ported from playground/gateway-local-shop/e2e_test.py: drive LocalShopAgent.chat() through a
// full shopping flow against the running MCP server (`pnpm server` on :8888), asserting the agent
// invoked tools and produced sensible output. Needs a model key. Run: node --import ./src/env.ts scripts/e2e.live.ts
import "../src/register.ts";
import { LogLevel, setupLogging } from "@shyftlabs/continuum-core";
import { bindPrincipal } from "@shyftlabs/continuum-session";
import { LocalShopAgent } from "../src/agent.ts";

const USER = "e2e-user";
const CONV = "e2e-conv-1";
const TURNS = [
  "Show me dog toys you have.",
  "Add the tennis ball 3-pack (p5) to my cart.",
  "What's in my cart right now?",
  "Great, please checkout.",
];

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

setupLogging({ level: LogLevel.INFO });
const agent = new LocalShopAgent();
console.log(`\n${"=".repeat(70)}\n  LOCAL SHOP AGENT — END-TO-END TEST\n${"=".repeat(70)}`);

await agent.initialize();
const toolNames = agent.tools.map((t) => t.function.name);
console.log(`\n[setup] ${agent.tools.length} tools discovered: ${toolNames.join(", ")}`);
check(agent.tools.length, "No tools discovered from MCP server!");
// MCP tools reach the LLM namespaced as "<server>__<tool>".
const expected = `${agent.config.mcpServerName}__search_products`;
check(toolNames.includes(expected), `${expected} tool missing (got ${toolNames})`);

const transcript: string[] = [];
try {
  // One shopper for the whole flow; sessions will not load or save without a bound principal.
  await bindPrincipal(USER, async () => {
    for (const [i, msg] of TURNS.entries()) {
      console.log(`\n--- Turn ${i + 1} ---\nUser: ${msg}`);
      const resp = await agent.chat(msg, USER, CONV);
      console.log(`Assistant: ${resp}`);
      check(resp && !resp.startsWith("Error:"), `Turn ${i + 1} failed: ${resp}`);
      transcript.push(resp.toLowerCase());
    }
  });
} finally {
  await agent.close();
}

const joined = transcript.join(" ");
const has = (...keys: string[]): boolean => keys.some((k) => joined.includes(k));
const checks: Record<string, boolean> = {
  "mentions a dog toy product": has("tennis ball", "ball", "toy"),
  "confirms cart / item added": has("cart", "added"),
  "completes checkout (order/total)": has("order", "ord-", "total", "checkout", "placed"),
};
console.log(`\n${"=".repeat(70)}\n  ASSERTIONS\n${"=".repeat(70)}`);
for (const [name, passed] of Object.entries(checks))
  console.log(`  [${passed ? "PASS" : "FAIL"}] ${name}`);
const ok = Object.values(checks).every(Boolean);
console.log(`\n${ok ? "✅ E2E PASSED" : "❌ E2E FAILED"}`);
// Exit explicitly: the shared Redis session socket stays open after shutdown (SHARED_SERVICES_ENABLED)
// and would keep Node's event loop alive, where Python's asyncio.run returns and the interpreter exits.
process.exit(ok ? 0 : 1);
