// Ported from playground/gateway-local-shop/context_test.py: the context-management web demo on
// :8081. A very low compressionThreshold makes compression fire quickly while testing.
// Usage: terminal 1 `pnpm server` (MCP server on :8888), terminal 2 `pnpm context-demo`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  getLogger,
  Handler,
  LogLevel,
  type LogRecord,
  setupLogging,
} from "@shyftlabs/continuum-core";
import { CompressionStrategy, ContextManagementConfig } from "@shyftlabs/continuum-llm";
import { bindPrincipal } from "@shyftlabs/continuum-session";
import { Hono } from "hono";
import { LocalShopAgent } from "./agent.ts";
import { defaultConfig } from "./config.ts";
import { ChatRequest, valid } from "./web.ts";

const MAX_EVENTS = 100;
const compressionEvents: { ts: string; level: string; msg: string }[] = [];

/** Intercepts context_management log lines and stores them for the UI. */
class CompressionCapture extends Handler {
  emit(record: LogRecord): void {
    const msg = record.getMessage();
    if (!/compress|threshold/i.test(msg)) return;
    compressionEvents.push({
      ts: new Date().toTimeString().slice(0, 8),
      level: record.levelname,
      msg,
    });
    if (compressionEvents.length > MAX_EVENTS) compressionEvents.shift();
  }
}

getLogger("continuum.llm.context_management").addHandler(new CompressionCapture());

const CONTEXT_CFG = new ContextManagementConfig({
  compressionStrategy: CompressionStrategy.SMART,
  compressionThreshold: 0.001,
  keepRecentMessages: 1,
});

/** LocalShopAgent with the ContextManagementConfig injected into its AgentConfig. */
export class ContextTestAgent extends LocalShopAgent {
  override _createAgent(): void {
    super._createAgent();
    if (this._agent) this._agent.config.contextManagement = CONTEXT_CFG;
  }
}

const HTML_PAGE = readFileSync(
  fileURLToPath(new URL("../public/context.html", import.meta.url)),
  "utf8",
);

let agent: ContextTestAgent | null = null;
let initError: string | null = null;

export const app = new Hono();

app.get("/", (c) => c.html(HTML_PAGE));

app.post("/chat", valid("json", ChatRequest), async (c) => {
  const req = c.req.valid("json");
  const shop = agent;
  if (!shop?._initialized) {
    return c.json({
      response: `Agent not connected. ${initError || "Start the MCP server: pnpm server"}`,
    });
  }
  // NOTE: `user_id` is a value the browser sent, not a verified identity (local demo only).
  const response = await bindPrincipal(req.user_id, () =>
    shop.chat(req.message, req.user_id, req.conversation_id),
  );
  return c.json({ response });
});

app.get("/context-events", (c) => c.json({ events: [...compressionEvents] }));

app.get("/status", (c) =>
  c.json({
    ready: Boolean(agent?._initialized),
    error: initError,
    tools: (agent?.tools ?? []).map((t) => t.function.name),
    config: CONTEXT_CFG.toDict(),
  }),
);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("./register.ts");
  const { serve } = await import("@hono/node-server");
  setupLogging({ level: LogLevel.INFO });
  console.log("=".repeat(55));
  console.log("  Context Management Test  —  http://localhost:8081");
  console.log("=".repeat(55));
  console.log("\nConfig: strategy=SMART, threshold=10%, keep_recent=2\n");
  console.log("Make sure MCP server is running first:\n  pnpm server\n");
  agent = new ContextTestAgent(defaultConfig);
  try {
    await agent.initialize();
    console.log(`✓ Agent ready — ${agent.tools.length} tools loaded`);
    console.log("  Context: threshold=1%, strategy=SMART, keep_recent=1");
  } catch (e) {
    initError = e instanceof Error ? e.message : String(e);
    console.log(`✗ Agent init failed: ${initError}`);
    console.log("Is the MCP server running?  pnpm server");
  }
  serve({ fetch: app.fetch, port: 8081, hostname: "0.0.0.0" });
}
