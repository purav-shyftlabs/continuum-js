// Ported from playground/gateway-local-shop/test.py: Smart Gateway checks without the MCP server.
// Checks that requests route through SMART_GATEWAY_URL; session_id / run_id are injected into
// body.metadata; gatewayMode flows into the x-portkey-router-mode header; a stateless agent uses
// run_id and a stateful one its session_id as the gateway session key.
// Requires a running Smart Gateway. Run: node --import ./src/env.ts scripts/gateway-check.live.ts
import "../src/register.ts";
import { AgentRunner, BaseAgent, RunnerConfig } from "@shyftlabs/continuum-agent";
import { getLogger, LogLevel, logId, settings, setupLogging } from "@shyftlabs/continuum-core";
import { getContainer, getLifecycleManager } from "@shyftlabs/continuum-runtime";
import { bindPrincipal } from "@shyftlabs/continuum-session";

const logger = getLogger("gateway-check");
const DIVIDER = "─".repeat(60);
// Never print the key itself, only whether it is set.
const keyState = (v: string | null | undefined): string => (v ? "set (hidden)" : "NOT SET");

function printGatewayStatus(): void {
  console.log(`\n${DIVIDER}\n  Smart Gateway Configuration\n${DIVIDER}`);
  console.log(
    `  SMART_GATEWAY_URL  : ${settings.smartGatewayUrl || "NOT SET — direct provider calls"}`,
  );
  console.log(`  SMART_GATEWAY_KEY  : ${keyState(settings.smartGatewayApiKey)}`);
  console.log(`  DEFAULT_MODE       : ${settings.smartGatewayDefaultMode}`);
  console.log(`${DIVIDER}\n`);
}

async function runTest(
  label: string,
  agent: BaseAgent,
  runner: AgentRunner,
  message: string,
  sessionId: string | null = null,
  userId = "test-user",
): Promise<void> {
  console.log(`\n${"=".repeat(60)}\n  TEST: ${label}`);
  console.log(`  model       : ${agent.model}`);
  console.log(
    `  gateway_mode: ${agent.gatewayMode || `(default: ${settings.smartGatewayDefaultMode})`}`,
  );
  console.log(`  session_id  : ${sessionId || "(none — will use run_id)"}`);
  console.log(`  message     : ${message}\n${"=".repeat(60)}`);
  const response = await bindPrincipal(userId, () =>
    runner.run(agent, message, { sessionId, userId }),
  );
  console.log(`\nResponse: ${response.content}`);
  console.log(`Status  : ${response.status}`);
}

setupLogging({ level: LogLevel.INFO });
printGatewayStatus();
if (!settings.smartGatewayUrl) {
  console.log("ERROR: SMART_GATEWAY_URL is not set. Cannot run gateway test.");
} else {
  const lifecycle = getLifecycleManager({
    failOnUnhealthy: false,
    verifyConnections: true,
    enableSignalHandlers: false,
  });
  await lifecycle.initialize();
  const container = getContainer();
  const runner = new AgentRunner({ container, config: new RunnerConfig({ defaultMaxTurns: 5 }) });
  const instructions = "You are a helpful assistant. Answer concisely.";
  // A: stateless, default mode (SMART_GATEWAY_DEFAULT_MODE); metadata session_id = run_id.
  const stateless = new BaseAgent({
    name: "stateless-assistant",
    instructions,
    model: "gpt-4o-mini",
  });
  // B: stateless, quality mode override (x-portkey-router-mode = quality).
  const quality = new BaseAgent({
    name: "quality-assistant",
    instructions,
    model: "gpt-4o-mini",
    gatewayMode: "quality",
  });
  // C: stateful; metadata session_id = the Redis session id, stable across turns.
  const stateful = new BaseAgent({
    name: "stateful-assistant",
    instructions,
    model: "gpt-4o-mini",
    gatewayMode: "modest",
  });

  let sessionId: string | null = null;
  const sessionClient = container.sessionClient;
  if (sessionClient?.isEnabled) {
    sessionId = await bindPrincipal("test-user", () =>
      sessionClient.getOrCreateSession(null, "test-user", "gateway-test-conv"),
    );
    logger.info("Created Redis session: %s", logId(sessionId));
  }
  for (const a of [stateless, quality, stateful]) runner.registerAgent(a);

  await runTest(
    "Stateless agent, default (modest) mode",
    stateless,
    runner,
    "What is 7 times 8? One short sentence.",
  );
  await runTest(
    "Stateless agent, quality mode override",
    quality,
    runner,
    "What is the capital of France? One word.",
  );
  if (sessionId) {
    await runTest(
      "Stateful agent, session_id from Redis",
      stateful,
      runner,
      "What is 3 + 3? One short sentence.",
      sessionId,
    );
    // Second turn: the gateway sees the same session_id and can track model continuity.
    await runTest(
      "Stateful agent, second turn (same session_id)",
      stateful,
      runner,
      "Now double the result you just gave me.",
      sessionId,
    );
  } else {
    console.log("\n(Skipping stateful tests — Redis session not available)");
  }
  console.log(`\n${DIVIDER}\n  All gateway tests complete.\n${DIVIDER}`);
  await lifecycle.shutdown();
  // Exit explicitly: the shared Redis session socket stays open after shutdown (SHARED_SERVICES_ENABLED)
  // and would keep Node's event loop alive, where Python's asyncio.run returns and the interpreter exits.
  process.exit(0);
}
