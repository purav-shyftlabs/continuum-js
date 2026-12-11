// Ported from playground/data-label-clinic/review.py: read both MCP servers' tool catalogues
// before trusting them.
//
//   pnpm review                         # print both catalogues
//   pnpm review --write-pins            # ...and approve them (the agent's path)
//   pnpm review --write-pins PATH       # ...and approve them elsewhere
//
// `continuum mcp inspect` can review the clinic, which needs no credentials. It cannot review the
// pharmacy: it sends a bare URL and the pharmacy requires a bearer token. `reviewServer` takes the
// server *object*, which already carries the header, and it is the only route for a stdio server.
//
// Reading and approving are separate acts on purpose. The ordinary path is to read this output and
// then run `continuum mcp approve clinic|pharmacy --pins tool-trust/tool-pins.json --all`.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewServer } from "@shyftlabs/continuum-tools";
// The SAME factory the agent uses, not a copy: a header omitted or a URL retyped here and you
// review one server while the agent runs another.
import { buildMcpServers, serverAddress } from "./agent.ts";
import { defaultConfig } from "./config.ts";

/**
 * `--write-pins` takes an optional PATH, matching `continuum mcp inspect`; the bare flag means the
 * path the agent reads. Absent means print only.
 */
export function parseArgs(argv: string[] = process.argv.slice(2)): { writePins: string | null } {
  let writePins: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--write-pins") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        writePins = next;
        i++;
      } else {
        writePins = defaultConfig.toolPinPath;
      }
    } else if (arg.startsWith("--write-pins=")) {
      writePins = arg.slice("--write-pins=".length);
    } else if (arg === "-h" || arg === "--help") {
      console.log("usage: pnpm review [--write-pins [PATH]]");
      process.exit(0);
    } else {
      console.error(`review: error: unrecognized arguments: ${arg}`);
      process.exit(2);
    }
  }
  return { writePins };
}

/** Print each server's catalogue; with `writePins`, also record it as approved there. */
export async function main(writePins: string | null): Promise<void> {
  if (writePins !== null && resolve(writePins) !== resolve(defaultConfig.toolPinPath)) {
    // Approving into a file the agent never opens approves nothing.
    console.log(
      `Note: writing to ${writePins}, but the agent reads ${defaultConfig.toolPinPath}. Change ClinicConfig.toolPinPath in src/config.ts if you meant to move it.\n`,
    );
  }
  for (const server of buildMcpServers()) {
    try {
      await reviewServer(server as never, { writePins });
    } catch (e) {
      // One unreachable server must not hide the other.
      console.log(
        `\nCould not review '${server.name}' at ${serverAddress(server)}: ${String((e as Error).message ?? e)}\n`,
      );
    } finally {
      await server.cleanup().catch(() => undefined);
    }
    console.log();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(parseArgs().writePins);
}
