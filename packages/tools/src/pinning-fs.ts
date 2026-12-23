// Port of continuum/tools/pinning.py (file half): the versioned pin file and the commands that
// write it. Node/Bun/Deno only (node:fs); the pure review helpers are in pinning.ts.
import type * as Fs from "node:fs";
import type * as Path from "node:path";
import {
  compareCodePoints,
  getLogger,
  isPlainObject,
  nodeBuiltin,
  pyDeepEqual,
  pyJsonDumps,
  pyJsonLoads,
  pyRepr,
} from "@shyftlabs/continuum-core";
import {
  formatToolCatalog,
  PIN_FORMAT_VERSION,
  type PinEntry,
  type ServerPins,
  shlexQuote,
  snapshotToolDigests,
} from "./pinning.js";
import type { MCPTool } from "./types.js";

// Loaded when a pin file is read or written, so edge bundles carry no node:* import.
const fs = (): typeof Fs => nodeBuiltin<typeof Fs>("node:fs");

export * from "./pinning.js";

const logger = getLogger("continuum.tools.pinning");

const pyError = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });

/** `json.dumps(value, indent=2, sort_keys=True)` (ensure_ascii, Python float repr). */
function dumpsIndented(value: unknown, level = 0): string {
  const inner = "  ".repeat(level + 1);
  const close = "  ".repeat(level);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((v) => inner + dumpsIndented(v, level + 1)).join(",\n")}\n${close}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(compareCodePoints);
    if (keys.length === 0) return "{}";
    const items = keys.map(
      (k) => `${inner}${pyJsonDumps(k)}: ${dumpsIndented(value[k], level + 1)}`,
    );
    return `{\n${items.join(",\n")}\n${close}}`;
  }
  return pyJsonDumps(value);
}

/**
 * Read a pin file, returning `server name -> tool name -> entry`.
 *
 * Best-effort by design: a missing, unreadable, corrupt, or future-versioned file degrades to "no
 * baseline" rather than taking an agent down. A version this code does not recognise is refused
 * rather than parsed optimistically.
 */
export function loadPins(path: string): Record<string, ServerPins> {
  let raw: unknown;
  try {
    // fatal: invalid UTF-8 is unreadable, as Python's read_text(encoding="utf-8") says; ignoreBOM
    // keeps a BOM for JSON to reject, as json.loads does. Exact numbers: stored schemas round-trip.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      fs().readFileSync(path),
    );
    raw = pyJsonLoads(text, { exactFloats: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    logger.warning("Ignoring unreadable MCP tool-pin file %s: %s", path, (e as Error).message);
    return {};
  }

  if (!isPlainObject(raw)) {
    logger.warning("Ignoring malformed MCP tool-pin file %s: expected a JSON object.", path);
    return {};
  }

  // Python compares `version != 1`, so `true` and `1.0` are accepted too.
  const version = raw.version;
  if (version !== true && !pyDeepEqual(version, PIN_FORMAT_VERSION)) {
    logger.warning(
      "Ignoring MCP tool-pin file %s: unsupported format version %r (this build reads version %s). Re-create it with `continuum mcp inspect URL --name SERVER --write-pins %s`.",
      path,
      version ?? null,
      PIN_FORMAT_VERSION,
      shlexQuote(path),
    );
    return {};
  }

  const servers = raw.servers;
  if (!isPlainObject(servers)) {
    logger.warning("Ignoring MCP tool-pin file %s: no 'servers' object.", path);
    return {};
  }

  return Object.fromEntries(
    Object.entries(servers)
      .filter(([, pins]) => isPlainObject(pins))
      .map(([name, pins]) => [
        name,
        Object.fromEntries(
          Object.entries(pins as Record<string, unknown>).filter(([, entry]) =>
            isPlainObject(entry),
          ),
        ) as ServerPins,
      ]),
  );
}

/**
 * Write `servers` to `path` in the current pin-file format. Whole-file write (callers merge
 * explicitly); sorted keys because the file is meant to be diffed. Byte-identical to Python's
 * `json.dumps(payload, indent=2, sort_keys=True)`.
 */
export function savePins(path: string, servers: Record<string, ServerPins>): void {
  const payload = { version: PIN_FORMAT_VERSION, servers };
  fs().mkdirSync(nodeBuiltin<typeof Path>("node:path").dirname(path), { recursive: true });
  fs().writeFileSync(path, dumpsIndented(payload), "utf8");
}

/**
 * Merge selected entries of `current` into the approved catalogue at `pinPath` (created if
 * absent); other servers and unselected tools are left alone. `tools` null/undefined approves the
 * whole of `current`; a name only in the approved catalogue is a removal and drops the entry.
 * Returns the names acted on, sorted.
 *
 * Throws `ValueError` on an empty selection or a name in neither catalogue: approving nothing while
 * reporting success would let a typo'd tool name read as "approved".
 */
export function approveTools(
  pinPath: string,
  serverName: string,
  current: ServerPins,
  options: { tools?: readonly string[] | null } = {},
): string[] {
  const existing = loadPins(pinPath);
  const approved = new Map<string, PinEntry>(
    Object.entries(Object.hasOwn(existing, serverName) ? (existing[serverName] as ServerPins) : {}),
  );
  const known = (): string[] =>
    [...new Set([...Object.keys(current), ...approved.keys()])].sort(compareCodePoints);

  let selected: string[];
  if (options.tools == null) {
    selected = known();
  } else {
    selected = [...new Set(options.tools)].sort(compareCodePoints);
    if (selected.length === 0) {
      throw pyError(
        "ValueError",
        "approve_tools() received an empty tool selection. Pass tools=None to approve the whole catalogue.",
      );
    }
    const unknown = selected.filter((t) => !Object.hasOwn(current, t) && !approved.has(t));
    if (unknown.length > 0) {
      throw pyError(
        "ValueError",
        `No such tool(s) on server ${pyRepr(serverName)}: ${pyRepr(unknown)}. ` +
          "Check for a typo -- approving a name that does not exist would report success and change nothing. " +
          `Known: ${pyRepr(known())}`,
      );
    }
  }

  for (const name of selected) {
    if (Object.hasOwn(current, name)) approved.set(name, current[name] as PinEntry);
    else approved.delete(name);
  }
  savePins(pinPath, withServer(existing, serverName, Object.fromEntries(approved)));
  return selected;
}

/** `pins` with `name` set to `entry` (own property even for "__proto__"). */
function withServer(
  pins: Record<string, ServerPins>,
  name: string,
  entry: ServerPins,
): Record<string, ServerPins> {
  return Object.fromEntries([...Object.entries(pins).filter(([k]) => k !== name), [name, entry]]);
}

/**
 * Re-file a server's approvals under a different name; returns the count. A move, not an
 * approval: entries are copied verbatim and no digest is recomputed.
 *
 * Throws `KeyError` when `old` has no entry, `ValueError` when the names are equal or `newName`
 * already has an entry (merging would bless a catalogue nobody compared).
 */
export function renameServer(pinPath: string, old: string, newName: string): number {
  if (old === newName) {
    throw pyError(
      "ValueError",
      `Old and new are the same name (${pyRepr(old)}); nothing to rename.`,
    );
  }
  const pins = loadPins(pinPath);
  if (!Object.hasOwn(pins, old)) {
    const known = Object.keys(pins).sort(compareCodePoints);
    throw pyError(
      "KeyError",
      `No approved catalogue for server ${pyRepr(old)} in ${pinPath}. Known: ${pyRepr(known)}`,
    );
  }
  if (Object.hasOwn(pins, newName)) {
    throw pyError(
      "ValueError",
      `Server ${pyRepr(newName)} already has an approved catalogue in ${pinPath}. ` +
        `Merging would accept ${pyRepr(old)}'s entries without anyone comparing them ` +
        `against ${pyRepr(newName)}'s. Review with\n\n` +
        `  continuum mcp diff ${shlexQuote(newName)} --pins ${shlexQuote(pinPath)}\n\n` +
        "or remove one of the two entries first.",
    );
  }
  const moved = pins[old] as ServerPins;
  const rest = Object.fromEntries(Object.entries(pins).filter(([k]) => k !== old));
  savePins(pinPath, withServer(rest, newName, moved));
  return Object.keys(moved).length;
}

/** The parts of a server {@link reviewServer} uses: any MCPServer satisfies it. */
export interface ReviewableServer {
  readonly name: string;
  /** The raw client session of a session-based server; absent on MCPServerFunction. */
  session?: { listTools(): Promise<{ tools: MCPTool[] }> } | null;
  connect?(): Promise<void>;
  cleanup?(): Promise<void>;
  listTools(): Promise<MCPTool[]>;
}

/**
 * Print a server's catalogue for review (works for every server type) and return the tools as the
 * server sent them. Reads the raw session catalogue, not `server.listTools()`, which strips
 * invisible characters and applies the trust gate. Connects and cleans up only a server it opened.
 * Writes nothing unless `writePins` is given (merged, other servers kept).
 */
export async function reviewServer(
  server: ReviewableServer,
  options: { writePins?: string | null; out?: (text: string) => void } = {},
): Promise<MCPTool[]> {
  const out = options.out ?? ((text: string) => console.log(text));
  let session = server.session ?? null;
  const openedHere = session === null && typeof server.connect === "function";
  if (openedHere) {
    await server.connect?.();
    session = server.session ?? null;
  }
  try {
    const tools =
      session !== null ? [...(await session.listTools()).tools] : [...(await server.listTools())];
    out(formatToolCatalog(server.name, tools));
    if (options.writePins != null) {
      const existing = loadPins(options.writePins);
      const snapshot = snapshotToolDigests(server.name, tools);
      savePins(options.writePins, withServer(existing, server.name, snapshot));
      out(`\nPinned ${tools.length} tool(s) for '${server.name}' to ${options.writePins}.`);
    }
    return tools;
  } finally {
    // Only what we opened: tearing down a transport the caller is using would be worse.
    if (openedHere) await server.cleanup?.();
  }
}
