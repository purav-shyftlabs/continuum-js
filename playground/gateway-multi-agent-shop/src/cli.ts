// Ported from playground/gateway-multi-agent-shop/cli.py: every workflow mode via the Smart Gateway.
//
// Usage:
//   Terminal 1:  pnpm server                  (start the MCP server on :8890)
//   Terminal 2:  pnpm cli --mode sequential   (pick a mode)
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { LogLevel, setupLogging } from "@shyftlabs/continuum-core";
import { bindPrincipal } from "@shyftlabs/continuum-session";
import { defaultConfig } from "./config.ts";
import {
  createWorkflow,
  errorText,
  MODES,
  systemOneStatus,
  systemOneUnavailable,
} from "./workflows/index.ts";

type Dict = Record<string, unknown>;

export const EXAMPLES: Record<string, string[]> = {
  sequential: ["buy dog food", "get me a cat toy", "I need a dog leash"],
  parallel: ["what's available for dogs and cats?", "show me all pet products"],
  loop: ["find me something under $10", "find a dog toy under $15"],
  scatter: ["compare p1 p2 and p5", "which of these is best value?"],
  supervised: ["write a buying guide for a new puppy", "create a pet care guide"],
  planner: ["set up for a new puppy", "I just got a cat, what do I need?"],
  debate: ["should I buy premium or budget dog food?", "premium vs budget cat food"],
  reflection: ["write a recommendation email for my friend", "draft a product review"],
  router: [
    "show me dog toys",
    "add p5 to my cart",
    "how often should I feed my cat?",
    "my puppy keeps chewing shoes, find a toy for that and add it to my cart",
  ],
  handoff: ["show me dog toys", "add p3 to my cart", "what's in my cart?", "checkout"],
};
// The System One modes take the same queries as the workflow they opt in.
for (const m of ["router", "loop", "reflection", "supervised"]) {
  EXAMPLES[`${m}-system-one`] = EXAMPLES[m] as string[];
}

function printHelp(mode: string): void {
  console.log(`
Commands:
  /mode     - Show current workflow mode
  /tools    - List available MCP tools
  /help     - Show this help
  /quit     - Exit

Example queries for '${mode}' mode:`);
  for (const q of EXAMPLES[mode] ?? []) console.log(`  "${q}"`);
  console.log();
}

const shortId = (): string => randomUUID().replaceAll("-", "").slice(0, 8);

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: "string", short: "m", default: "sequential" },
      user: { type: "string", short: "u" },
    },
  });
  const mode = values.mode as string;
  if (!Object.hasOwn(MODES, mode)) {
    console.error(
      `cli.ts: error: argument --mode/-m: invalid choice: '${mode}' (choose from ${Object.keys(MODES).join(", ")})`,
    );
    process.exitCode = 2;
    return;
  }

  setupLogging({ level: LogLevel.DEBUG });

  const description = defaultConfig.modeDescriptions[mode] ?? "";
  console.log("=".repeat(64));
  console.log(`  Gateway Multi-Agent Shop  —  mode: ${mode.toUpperCase()}`);
  console.log(`  ${description}`);
  console.log(`  gateway: ${process.env.SMART_GATEWAY_URL ?? "NOT SET"}`);
  if (MODES[mode]?.systemOne)
    console.log(`  System One: ${systemOneStatus().backend || "NOT SET"}`);
  console.log("=".repeat(64));
  console.log();

  const unavailable = systemOneUnavailable(mode);
  if (unavailable) {
    console.log(unavailable);
    return;
  }
  console.log("Make sure the MCP server is running:");
  console.log("  pnpm server   (in another terminal)");
  console.log();

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const userId =
      values.user ||
      (await rl.question("Enter user ID (or Enter for auto): ")).trim() ||
      `user-${shortId()}`;
    const conversationId = `conv-${shortId()}`;

    console.log(`\nUser: ${userId}  |  Conversation: ${conversationId}`);
    console.log("Connecting...\n");

    const workflow = createWorkflow(mode);
    try {
      await workflow.initialize();
      console.log(`✓ Ready! ${workflow.tools.length} tools loaded.`);
      console.log("Type /help for commands or start chatting!\n");
    } catch (e) {
      console.log(`\nFailed to connect: ${errorText(e)}`);
      console.log("Is the MCP server running?  pnpm server");
      return;
    }

    try {
      for (;;) {
        let userInput: string;
        try {
          userInput = (await rl.question("You: ")).trim();
        } catch {
          console.log("\nGoodbye!"); // Ctrl-C / Ctrl-D closes the prompt
          break;
        }
        if (!userInput) continue;

        if (userInput.startsWith("/")) {
          const cmd = userInput.toLowerCase();
          if (cmd === "/quit" || cmd === "/exit") {
            console.log("Goodbye!");
            break;
          } else if (cmd === "/help") {
            printHelp(mode);
          } else if (cmd === "/mode") {
            console.log(`\n  Mode: ${mode}  —  ${description}\n`);
          } else if (cmd === "/tools") {
            console.log(`\nAvailable Tools (${workflow.tools.length}):`);
            for (const t of workflow.tools) {
              const f = ((t as Dict).function ?? {}) as Dict;
              const desc = String(f.description ?? "").slice(0, 80);
              console.log(`  • ${String(f.name ?? "?")} — ${desc}`);
            }
            console.log();
          } else {
            console.log("Unknown command. Type /help.");
          }
          continue;
        }

        console.log("\nThinking...\n");
        try {
          // Sessions record an owner and will not load or save without a bound caller identity. A
          // CLI has no login, so the id chosen at startup is all there is: fine for a single-user
          // demo, but a served application must bind an id it derived from a verified credential
          // rather than one the caller supplied.
          const response = await bindPrincipal(userId, () =>
            workflow.chat(userInput, userId, conversationId),
          );
          console.log(`Assistant: ${response}\n`);
        } catch (e) {
          console.log(`\nError: ${errorText(e)}\n`);
        }
      }
    } finally {
      await workflow.close();
    }
  } finally {
    rl.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("@shyftlabs/continuum-runtime");
  await import("@shyftlabs/continuum-llm-openai/register");
  await import("../../_shared/providers.ts");
  await main();
}
