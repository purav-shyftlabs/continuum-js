// Port of the command handlers, parser and entry point of continuum/cli.py.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Argument, Command, CommanderError } from "commander";
import { buildComposeCommand, composeFilePath, PROFILES, PROJECT_NAME } from "./compose.js";
import { applyManagedEnv, ensureMinioSecret } from "./env.js";
import { jsonSpec } from "./json-spec.js";
import {
  _cmdMcpApprove,
  _cmdMcpDiff,
  _cmdMcpInspect,
  _cmdMcpRename,
  type CliArgs,
} from "./mcp-commands.js";

/** Conventional name for the approved MCP tool catalogue, so `mcp diff`/`approve` need no flag. */
export const DEFAULT_PIN_FILE = "tool-pins.json";

/** A command handler: returns the process exit code. */
export type CommandHandler = (args: CliArgs) => number | Promise<number>;

/** `shutil.which`: the first executable `name` on PATH (with PATHEXT on Windows), or null. */
export function which(name: string): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** Return [ok, message]. False if docker is missing or the daemon is unreachable. */
export function _dockerAvailable(): [boolean, string] {
  if (which("docker") === null) {
    return [
      false,
      "Docker is not installed or not on PATH. See https://docs.docker.com/get-docker/",
    ];
  }
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    return [false, "Docker is installed but the daemon is not running. Start Docker and retry."];
  }
  return [true, ""];
}

function run(argv: string[]): number {
  console.log(`$ ${argv.join(" ")}`);
  const [cmd = "", ...rest] = argv;
  const env = { ...process.env, COMPOSE_PROJECT_NAME: PROJECT_NAME };
  return spawnSync(cmd, rest, { stdio: "inherit", env }).status ?? 1;
}

const cwdEnv = (): string => join(process.cwd(), ".env");
const envFile = (): string | null => (existsSync(cwdEnv()) ? cwdEnv() : null);

/** `continuum up [profile]`. */
export function _cmdUp(args: CliArgs): number {
  const [ok, message] = _dockerAvailable();
  if (!ok) {
    console.error(`error: ${message}`);
    return 1;
  }
  const profile = String(args.profile);
  const envPath = cwdEnv();
  for (const msg of ensureMinioSecret(envPath)) {
    if (msg.startsWith("warning:")) console.error(msg);
    else console.log(msg);
  }
  for (const warning of applyManagedEnv(envPath, profile)) console.error(`warning: ${warning}`);
  console.log(`Configured .env for '${profile}' profile (${envPath}).`);
  return run(buildComposeCommand("up", profile, { envFile: envPath }));
}

/** `continuum down [-v]`. */
export function _cmdDown(args: CliArgs): number {
  const extraArgs = args.volumes ? ["-v"] : [];
  return run(buildComposeCommand("down", null, { envFile: envFile(), extraArgs }));
}

/** `continuum status` (docker compose ps). */
export function _cmdStatus(_args: CliArgs): number {
  return run(buildComposeCommand("ps", null, { envFile: envFile() }));
}

/** `continuum logs [service] [-f]`. */
export function _cmdLogs(args: CliArgs): number {
  const extraArgs = [
    ...(args.follow ? ["-f"] : []),
    ...(args.service ? [String(args.service)] : []),
  ];
  return run(buildComposeCommand("logs", null, { envFile: envFile(), extraArgs }));
}

/** `continuum config-path`. */
export function _cmdConfigPath(_args: CliArgs): number {
  console.log(composeFilePath());
  return 0;
}

const parsed = new WeakMap<Command, CliArgs>();

/** Registers `func` as the leaf's action: it records argparse-style args on the root command. */
function leaf(cmd: Command, func: CommandHandler): Command {
  return cmd.action(function (this: Command) {
    const args: CliArgs = { ...this.opts(), func };
    this.registeredArguments.forEach((a, i) => {
      args[a.name()] = this.processedArgs[i] ?? null;
    });
    let root: Command = this;
    while (root.parent) root = root.parent;
    parsed.set(root, args);
  });
}

const collect = (value: string, previous: string[]): string[] => [...previous, value];

const RECORD_HELP =
  "Where the runtime records what the server served. Defaults to a hidden " +
  "sibling of --pins; set it only if the application set " +
  "ToolTrustConfig(record_path=...).";
const PINS_HELP = `Approved catalogue (default: ${DEFAULT_PIN_FILE}).`;
const SERVER_HELP = "Server name, as passed to MCPServer(name=...).";

/** The `continuum` command tree (argparse's `build_parser`); parse with {@link parseArgs}. */
export function buildParser(): Command {
  const parser = new Command("continuum")
    .description("Continuum infrastructure orchestration.")
    .exitOverride()
    .allowExcessArguments(false);

  leaf(
    parser
      .command("up")
      .description("Start infra containers (default profile: minimal).")
      .addArgument(
        new Argument("[profile]", "Deployment tier to start.")
          .choices(Object.keys(PROFILES))
          .default("minimal"),
      ),
    _cmdUp,
  );
  leaf(
    parser
      .command("down")
      .description("Stop and remove infra containers.")
      .option("-v, --volumes", "Also remove named volumes (data loss).", false),
    _cmdDown,
  );
  leaf(
    parser.command("status").description("Show container status (docker compose ps)."),
    _cmdStatus,
  );
  leaf(
    parser
      .command("logs")
      .description("Show container logs.")
      .argument("[service]", "Limit to one service.")
      .option("-f, --follow", "Follow log output.", false),
    _cmdLogs,
  );
  leaf(
    parser.command("config-path").description("Print the path to the bundled docker-compose.yml."),
    _cmdConfigPath,
  );

  const mcp = parser.command("mcp").description("Inspect MCP servers before trusting them.");
  leaf(
    mcp
      .command("inspect")
      .summary("Print a server's tool descriptions and schemas for review.")
      .description(
        "Print every tool description and parameter description a remote MCP " +
          "server reports. This text reaches the model's prompt verbatim and " +
          "instructs it, so read it before connecting an agent to the server. " +
          "Hidden/invisible characters are flagged rather than removed.",
      )
      .argument("<url>", "Streamable-HTTP MCP endpoint, e.g. http://host:8931/mcp")
      .option("--name <name>", "Name to record for this server (defaults to the URL).")
      .option(
        "--write-pins <PATH>",
        "After printing, record the reviewed catalogue to PATH. Pass the same path " +
          "as ToolTrustConfig(pin_path=...) to the MCPServer to have later changes " +
          "reported.",
      ),
    _cmdMcpInspect,
  );
  leaf(
    mcp
      .command("diff")
      .summary("Show how a server's tools changed since you approved them.")
      .description(
        "Compare the approved catalogue against what the server last served. " +
          "Works from files alone -- no connection needed -- so what you review is " +
          "the text the agent actually saw. Exits non-zero while differences remain, " +
          "so it can gate CI.",
      )
      .argument("<server>", SERVER_HELP)
      .option("--pins <PATH>", PINS_HELP, DEFAULT_PIN_FILE)
      .option("--record <PATH>", RECORD_HELP),
    _cmdMcpDiff,
  );
  leaf(
    mcp
      .command("approve")
      .summary("Accept reviewed changes into the approved catalogue.")
      .description(
        "Promote entries from the server's last-seen record into the approved " +
          "catalogue. Per tool, so one benign change can be accepted without also " +
          "approving an unrelated one you have not accepted. Run `mcp diff` first.",
      )
      .argument("<server>", SERVER_HELP)
      .option("--tool <NAME>", "Approve this tool. Repeatable.", collect, [])
      .option("--all", "Approve every difference for this server.", false)
      .option("--pins <PATH>", PINS_HELP, DEFAULT_PIN_FILE)
      .option("--record <PATH>", RECORD_HELP),
    _cmdMcpApprove,
  );
  leaf(
    mcp
      .command("rename")
      .summary("Re-file a server's approvals under a different name.")
      .description(
        "Move an approved catalogue from one server name to another. Approvals " +
          "are keyed by the name passed to MCPServer(name=...) -- and a server " +
          "created without one is named after its URL, so moving it orphans every " +
          "approval and the agent then refuses it as unreviewed. This is a move, " +
          "not an approval: entries are copied verbatim, so nothing needs " +
          "re-reading. Use `mcp approve` when the tools themselves changed.",
      )
      .argument("<old>", "Name the approvals are currently filed under.")
      .argument("<new>", "Name the server reports now.")
      .option("--pins <PATH>", PINS_HELP, DEFAULT_PIN_FILE),
    _cmdMcpRename,
  );
  return parser;
}

/**
 * Parse `argv` (without the program name) like argparse's `parse_args`. Throws a
 * `CommanderError` on a usage error or after printing help.
 */
export function parseArgs(argv: readonly string[], parser: Command = buildParser()): CliArgs {
  parser.parse([...argv], { from: "user" });
  const args = parsed.get(parser);
  if (!args) throw new CommanderError(2, "continuum.noCommand", "no command given");
  return args;
}

/** Run the CLI; resolves to the exit code (usage errors 2, help 0). */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  // Hidden: the parser definition, checked against Python's build_parser() by conformance.
  if (argv[0] === "--json-spec") {
    console.log(JSON.stringify({ prog: "continuum", ...jsonSpec(buildParser()) }));
    return 0;
  }
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode === 0 ? 0 : 2;
    throw e;
  }
  return await (args.func as CommandHandler)(args);
}
