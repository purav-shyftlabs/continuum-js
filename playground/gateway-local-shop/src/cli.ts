// Ported from playground/gateway-local-shop/cli.py: terminal chat with the Local Shop agent.
// Tests MCPServerStreamableHttp (HTTP transport) + session + memory against the local MCP server.
// Usage: terminal 1 `pnpm server` (MCP server), terminal 2 `pnpm cli` (agent).
import "./register.ts";
import { randomUUID } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { healthCheckAll } from "@shyftlabs/continuum-connectors";
import { LogLevel, setupLogging } from "@shyftlabs/continuum-core";
import { getMetricsCollector } from "@shyftlabs/continuum-observability";
import { getContainer, HealthCheck } from "@shyftlabs/continuum-runtime";
import { bindPrincipal } from "@shyftlabs/continuum-session";
import { createShopAgent, type LocalShopAgent } from "./agent.ts";

const hex8 = (): string => randomUUID().replaceAll("-", "").slice(0, 8);
const pyBool = (v: unknown): string => (v ? "True" : "False");

function printHelp(): void {
  console.log(`
Commands:
  /session    - Show session info
  /connectors - Show external-service connectors (mode + health)
  /health     - Show session-persistence health check + degraded metric
  /clear      - Clear screen
  /help       - Show this help
  /quit       - Exit

Example queries:
  "show me dog toys"
  "add p5 to my cart"          (use product ID from search results)
  "what's in my cart?"
  "checkout"
`);
}

/** Each connector's connection mode plus a live health probe (healthCheckAll). */
async function printConnectors(): Promise<void> {
  const connectors = getContainer().connectors;
  console.log("\nConnectors (configured connection per service):");
  for (const name of Object.keys(connectors).sort()) {
    const d: Record<string, unknown> = connectors[name]?.describe() ?? {};
    const host = String(d.host || d.endpoint || "-");
    console.log(
      `  • ${name.padEnd(13)} mode=${String(d.mode).padEnd(12)} ` +
        `enabled=${pyBool(d.enabled).padEnd(5)} configured=${pyBool(d.configured).padEnd(5)} host=${host}`,
    );
  }
  console.log("\nLive health probe (health_check_all):");
  const report = await healthCheckAll();
  for (const name of Object.keys(report).sort()) {
    console.log(`  • ${name.padEnd(13)} ${report[name]?.status}`);
  }
  console.log();
}

/** The session-persistence health check and the degraded gauge. */
async function printHealth(): Promise<void> {
  const result = await new HealthCheck()._checkSessionPersistence();
  console.log(`\n  session_persistence: ${result.status} — ${result.message}`);
  console.log("  details:", result.details);
  const samples = getMetricsCollector()._custom_metrics.session_persistence_degraded ?? [];
  const latest = samples.length ? samples[samples.length - 1] : "(not emitted yet)";
  console.log(`  metric session_persistence_degraded = ${latest}\n`);
}

async function main(): Promise<void> {
  setupLogging({ level: LogLevel.INFO });
  console.log("=".repeat(60));
  console.log("  Local Shop Agent — MCPServerStreamableHttp test");
  console.log("=".repeat(60));
  console.log("\nMake sure the MCP server is running:\n  pnpm server   (in another terminal)\n");

  const rl = createInterface({ input: stdin, output: stdout });
  const userId =
    (await rl.question("Enter user ID (or Enter for auto): ")).trim() || `cli-${hex8()}`;
  // The agent takes userId / conversationId per chat() call, so they live for this CLI session.
  const conversationId = `cli-conv-${hex8()}`;

  console.log("\nConnecting to local MCP server...");
  let agent: LocalShopAgent;
  try {
    agent = await createShopAgent();
    console.log("✓ Ready!");
    console.log(`  User:         ${userId}`);
    console.log(`  Conversation: ${conversationId}`);
    console.log("\nType /help for commands or start chatting!\n");
  } catch (e) {
    console.log(`\nFailed to connect: ${e instanceof Error ? e.message : String(e)}`);
    console.log("Is the MCP server running?  pnpm server");
    rl.close();
    return;
  }

  rl.on("SIGINT", () => rl.close());
  try {
    for (;;) {
      let input: string;
      try {
        input = (await rl.question("You: ")).trim();
      } catch {
        console.log("\nGoodbye!"); // Ctrl+C / Ctrl+D closed the prompt
        break;
      }
      if (!input) continue;
      if (input.startsWith("/")) {
        const cmd = input.toLowerCase();
        if (cmd === "/quit" || cmd === "/exit") {
          console.log("Goodbye!");
          break;
        } else if (cmd === "/help") printHelp();
        else if (cmd === "/session") {
          console.log(`\n  User ID:         ${userId}`);
          console.log(`  Conversation ID: ${conversationId}`);
          const scl = getContainer().sessionClient;
          if (scl) {
            console.log(`  Fallback mode:   ${scl.config.fallback_mode}`);
            console.log(`  Degraded:        ${pyBool(scl.persistenceDegraded)}`);
          } else console.log("  Sessions:        disabled");
          console.log();
        } else if (cmd === "/connectors") await printConnectors();
        else if (cmd === "/health") await printHealth();
        else if (cmd === "/clear") console.clear();
        else console.log("Unknown command. Type /help.");
        continue;
      }
      console.log("\nThinking...");
      try {
        // Sessions record an owner and will not load or save without a bound caller identity. A
        // CLI has no login, so the id typed at startup is all there is (fine for a local demo).
        const response = await bindPrincipal(userId, () =>
          agent.chat(input, userId, conversationId),
        );
        console.log(`\nAssistant: ${response}\n`);
      } catch (e) {
        console.log(`\nError: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
  } finally {
    rl.close();
    await agent.close();
  }
}

await main();
