// Port of the `continuum mcp inspect|diff|approve|rename` handlers of continuum/cli.py.

import { pyRepr } from "@shyftlabs/continuum-core";
import {
  approveTools,
  diffCatalogs,
  formatCatalogDiff,
  formatToolCatalog,
  loadPins,
  MCPServerStreamableHttp,
  type MCPTool,
  renameServer,
  type ServerPins,
  savePins,
  snapshotToolDigests,
  ToolTrustConfig,
} from "@shyftlabs/continuum-tools";

/** Parsed arguments of one `continuum` command (argparse's Namespace). */
export type CliArgs = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const errorName = (e: unknown): string | undefined => (e as Error | null)?.name;
/** Node's counterpart of Python's OSError: a system error with a syscall. */
const isOSError = (e: unknown): boolean =>
  typeof (e as NodeJS.ErrnoException | null)?.code === "string" &&
  typeof (e as NodeJS.ErrnoException).syscall === "string";

/**
 * Print a remote MCP server's tool catalogue for human review.
 *
 * Exists because "read the descriptions before you trust a server" was advice nobody could act on:
 * there was no way to see what a server ships without hand-writing an async script.
 *
 * The pin file is a *byproduct* of reviewing, written only when asked. A command that emitted pins
 * without showing the contents would make pin-without-reading the easy path.
 */
export async function _cmdMcpInspect(args: CliArgs): Promise<number> {
  const url = str(args.url) ?? "";
  const server = new MCPServerStreamableHttp(
    { url },
    { name: str(args.name) || url, cacheToolsList: false },
  );
  let tools: MCPTool[];
  try {
    await server.connect();
    // Bypass listTools() so the catalogue is shown exactly as sent -- unfiltered and, crucially,
    // with invisible characters intact so they can be reported rather than silently cleaned.
    if (server.session === null) throw new Error("MCP server has no session after connect()");
    tools = (await server.session.listTools()).tools;
  } catch (e) {
    console.error(`Could not inspect ${url}: ${(e as Error)?.message ?? String(e)}`);
    return 1;
  } finally {
    await server.cleanup();
  }

  console.log(formatToolCatalog(server.name, tools));

  const writePins = str(args.writePins);
  if (writePins) {
    // Merge, never replace the whole file: other servers' approvals are not ours to discard.
    // loadPins/savePins are shared with the runtime so the file this writes is the file the
    // agent reads.
    const existing = loadPins(writePins);
    // defineProperty, not assignment: "__proto__" must be an own key, as in Python.
    Object.defineProperty(existing, server.name, {
      value: snapshotToolDigests(server.name, tools),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    savePins(writePins, existing);
    console.log(`\nPinned ${tools.length} tool(s) for '${server.name}' to ${writePins}.`);
    console.log(
      "Pass trust_config=ToolTrustConfig(pin_path=...) to the MCPServer " +
        "to have drift reported at runtime.",
    );
  }
  return 0;
}

// --- offline review of a recorded catalogue ---
//
// Both commands below work from files alone, never a live server. The runtime already recorded
// what it was served; asking the server again would mean reviewing whatever it happens to say now
// rather than the text the diff showed.

const recordPathOf = (args: CliArgs): string =>
  // pinPath is set, so lastSeenPath is never null.
  new ToolTrustConfig({ pinPath: str(args.pins), recordPath: str(args.record) })
    .lastSeenPath as string;

const serverPins = (path: string, server: string): ServerPins => {
  const pins = loadPins(path);
  return Object.hasOwn(pins, server) ? (pins[server] as ServerPins) : {};
};

/** Return [pin path, approved entries, last-seen entries] for one server. */
export function _readCatalogues(args: CliArgs): [string, ServerPins, ServerPins] {
  const pinPath = str(args.pins) ?? "";
  const server = str(args.server) ?? "";
  // --record mirrors ToolTrustConfig(record_path=...): a deployment that mounts the approval
  // read-only has to put the record elsewhere.
  return [pinPath, serverPins(pinPath, server), serverPins(recordPathOf(args), server)];
}

const isEmpty = (pins: ServerPins): boolean => Object.keys(pins).length === 0;

/**
 * Show what changed since the catalogue was approved.
 *
 * Exits non-zero when differences remain, so it works as a CI gate the same way `npm ci` fails on
 * a stale lockfile.
 */
export function _cmdMcpDiff(args: CliArgs): number {
  const [pinPath, approved, lastSeen] = _readCatalogues(args);
  const server = str(args.server) ?? "";

  if (isEmpty(approved) && isEmpty(lastSeen)) {
    // Far more often a wrong --pins path than a genuinely untouched setup; exit 2 so it is
    // neither "clean" nor "drifted".
    console.log(
      `No catalogue for server '${server}' at ${pinPath} (or its record).\n` +
        "Check --pins points where the application's ToolTrustConfig(pin_path=...) " +
        "does, and --record if it sets record_path.",
    );
    return 2;
  }

  if (isEmpty(lastSeen)) {
    // Distinct from "no differences": nothing has run against this server yet.
    console.log(
      `Server '${server}' has not been observed yet — run the agent once, ` +
        "then re-run this command to see what it served.",
    );
    return 0;
  }

  const diffs = diffCatalogs(approved, lastSeen);
  console.log(formatCatalogDiff(server, diffs, pinPath));
  return diffs.length > 0 ? 1 : 0;
}

const readOnlyHint = (pinPath: string, e: unknown, verb: string): string =>
  `Could not write ${pinPath}: ${(e as Error).message}.\n` +
  "If this deployment mounts the approved catalogue read-only, that is " +
  `working as intended -- ${verb} where the file is authored${verb === "approve" ? " (and reviewed)" : ""}, then redeploy it.`;

/** Promote reviewed entries from the last-seen record into the approved file. */
export function _cmdMcpApprove(args: CliArgs): number {
  const tool = (args.tool as string[] | undefined) ?? [];
  if (tool.length === 0 && !args.all) {
    // Defaulting to --all would make the dangerous option the one you get by not thinking.
    console.error(
      "Specify what to approve: --tool NAME (repeatable) or --all. " +
        "Run `continuum mcp diff` first to see the differences.",
    );
    return 2;
  }

  const [pinPath, , lastSeen] = _readCatalogues(args);
  const server = str(args.server) ?? "";
  if (isEmpty(lastSeen)) {
    // Approving from an absent record would write an empty catalogue, which under
    // on_unreviewed="block" silently blocks every tool on the server.
    console.error(
      `No record of server '${server}' at ${recordPathOf(args)} — nothing to approve.\n` +
        "Check --pins points where the application's ToolTrustConfig(pin_path=...) " +
        "does (and --record if it sets record_path). If the agent has genuinely " +
        "never run against this server, run it once so its catalogue is observed.",
    );
    return 1;
  }

  let approved: string[];
  try {
    approved = approveTools(pinPath, server, lastSeen, { tools: tool.length > 0 ? tool : null });
  } catch (e) {
    if (errorName(e) === "ValueError") {
      console.error((e as Error).message);
      return 1;
    }
    // Expected wherever the approval is deliberately immutable (a read-only mount).
    if (isOSError(e)) {
      console.error(readOnlyHint(pinPath, e, "approve"));
      return 1;
    }
    throw e;
  }

  console.log(
    `Approved ${approved.length} tool(s) for '${server}' in ${pinPath}: ${pyRepr(approved)}`,
  );
  return 0;
}

/** Move a server's approvals to a new name, without re-approving them. */
export function _cmdMcpRename(args: CliArgs): number {
  const pinPath = str(args.pins) ?? "";
  const old = str(args.old) ?? "";
  const newName = str(args.new) ?? "";
  let moved: number;
  try {
    moved = renameServer(pinPath, old, newName);
  } catch (e) {
    if (errorName(e) === "KeyError" || errorName(e) === "ValueError") {
      console.error((e as Error).message);
      return 1;
    }
    if (isOSError(e)) {
      console.error(readOnlyHint(pinPath, e, "rename"));
      return 1;
    }
    throw e;
  }

  console.log(`Moved ${moved} approved tool(s) from '${old}' to '${newName}' in ${pinPath}.`);
  console.log(
    "The runtime's last-seen record is keyed by server name too, and is not " +
      "moved: it is rewritten on the next fetch.",
  );
  return 0;
}
