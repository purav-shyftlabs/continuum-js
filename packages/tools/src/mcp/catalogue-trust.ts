// Port of continuum/tools/mcp.py L374-L1060: the tool-catalogue drift tripwire and trust gate of
// _MCPServerWithClientSession (security finding F3), split out of session-server.ts for size.
import {
  compareCodePoints,
  getLogger,
  isPlainObject,
  pyJsonDumps,
  pyRepr,
} from "@shyftlabs/continuum-core";
import { getMetricsCollector } from "@shyftlabs/continuum-observability";
import { MCPServerUnreviewedError } from "../exceptions.js";
import { exactInputSchema, toolDigest } from "../hardening.js";
import {
  findIdenticalCatalog,
  loadPins,
  type PinEntry,
  type ServerPins,
  savePins,
  shlexQuote,
  snapshotToolDigests,
} from "../pinning-fs.js";
import { type MCPTool, ToolChangeEvent, type ToolTrustConfig, type TrustAction } from "../types.js";

const logger = getLogger("continuum.tools.mcp");

/** The parts of a session server the trust layer reads. */
export interface TrustedServer {
  readonly name: string;
  readonly reviewUrl: string | null;
  readonly reviewUnavailableReason: string | null;
  readonly nameIsDerived: boolean;
  trustConfig: ToolTrustConfig;
}

const sorted = (names: Iterable<string>): string[] => [...names].sort(compareCodePoints);

/** Python truthiness of a JSON value. */
const truthy = (v: unknown): boolean =>
  Array.isArray(v)
    ? v.length > 0
    : isPlainObject(v)
      ? Object.keys(v).length > 0
      : v !== null && v !== undefined && v !== false && v !== 0 && v !== "";

/** A Node system error (Python `OSError`): it carries a string `code` such as `EACCES`. */
const isOsError = (e: unknown): boolean =>
  e instanceof Error && typeof (e as { code?: unknown }).code === "string";

/**
 * Per-server F3 state: the raw-digest baseline of the drift tripwire, and enforcement of
 * `onUnreviewed` / `onDrift` against the approved catalogue. The runtime writes only the
 * last-seen record, never the approved file (`pinPath`).
 */
export class CatalogueTrust {
  private toolDigests: Record<string, string> | null = null;
  private previousEntries: ServerPins = {};
  private warnedInertPolicy = false;

  constructor(private readonly server: TrustedServer) {}

  /** This server's approved catalogue (read-only from the runtime's point of view). */
  loadApproved(): ServerPins {
    const path = this.server.trustConfig.pinPath;
    if (path === null) return {};
    return loadPins(path)[this.server.name] ?? {};
  }

  /** Baseline RAW digests: the last-seen record, else the approved catalogue; loaded once. */
  private loadToolDigests(): Record<string, string> {
    if (this.toolDigests !== null) return this.toolDigests;
    let entries: ServerPins = {};
    const lastSeen = this.server.trustConfig.lastSeenPath;
    if (lastSeen !== null) entries = loadPins(lastSeen)[this.server.name] ?? {};
    if (Object.keys(entries).length === 0) entries = this.loadApproved();
    // Kept whole: rename detection needs the previous inputSchema.
    this.previousEntries = entries;
    this.toolDigests = {};
    for (const [name, entry] of Object.entries(entries)) {
      if (isPlainObject(entry) && typeof entry.raw === "string") this.toolDigests[name] = entry.raw;
    }
    return this.toolDigests;
  }

  /** Record what the server just served, into the last-seen file only; write failures are a log line. */
  private saveToolDigests(digests: Record<string, string>, tools: readonly MCPTool[]): void {
    this.toolDigests = digests;
    const recorded: ServerPins = {};
    for (const [name, entry] of Object.entries(snapshotToolDigests(this.server.name, tools))) {
      if (Object.hasOwn(digests, name)) recorded[name] = entry;
    }
    this.previousEntries = recorded;
    const path = this.server.trustConfig.lastSeenPath;
    if (path === null) return;
    try {
      const existing = loadPins(path);
      existing[this.server.name] = recorded;
      savePins(path, existing);
    } catch (e) {
      if (!isOsError(e)) throw e;
      logger.warning(
        "Could not write MCP tool-record file %s: %s. Drift across process restarts will not be reported; enforcement is unaffected.",
        path,
        (e as Error).message,
      );
    }
  }

  /** Pair each removed tool with an added one of identical non-trivial schema, or an appended description. */
  private detectRenames(
    added: string[],
    removed: string[],
    tools: readonly MCPTool[],
  ): [string, string][] {
    if (added.length === 0 || removed.length === 0) return [];
    const byName = new Map(tools.map((t) => [t.name, t]));
    const shape = (schema: unknown): string =>
      pyJsonDumps(truthy(schema) ? schema : {}, { sortKeys: true });
    const unclaimed = [...added];
    const pairs: [string, string][] = [];
    for (const gone of removed) {
      const entry: PinEntry | undefined = this.previousEntries[gone];
      if (!isPlainObject(entry)) continue;
      const oldSchema = entry.inputSchema;
      const oldDescription = truthy(entry.description) ? String(entry.description) : "";
      for (const candidate of unclaimed) {
        const tool = byName.get(candidate);
        if (tool === undefined) continue;
        const sameRealSchema =
          shape(exactInputSchema(tool)) === shape(oldSchema) &&
          isPlainObject(oldSchema) &&
          truthy(oldSchema.properties);
        const appended =
          oldDescription !== "" && (tool.description || "").startsWith(oldDescription);
        if (sameRealSchema || appended) {
          unclaimed.splice(unclaimed.indexOf(candidate), 1);
          pairs.push([gone, candidate]);
          break;
        }
      }
    }
    return pairs;
  }

  /** Tripwire: report tools whose raw description/schema changed since last seen, then re-record. */
  checkToolDigests(tools: readonly MCPTool[]): ToolChangeEvent {
    const name = this.server.name;
    const previous = this.loadToolDigests();
    const current: Record<string, string> = {};
    for (const tool of tools) current[tool.name] = toolDigest(tool);
    const event = new ToolChangeEvent({ serverName: name });

    if (Object.keys(previous).length === 0) {
      this.saveToolDigests(current, tools);
      return event;
    }
    const has = (o: object, k: string) => Object.hasOwn(o, k);
    event.changed = sorted(
      Object.keys(current).filter((n) => has(previous, n) && previous[n] !== current[n]),
    );
    event.added = sorted(Object.keys(current).filter((n) => !has(previous, n)));
    event.removed = sorted(Object.keys(previous).filter((n) => !has(current, n)));
    const renames = this.detectRenames(event.added, event.removed, tools);

    if (event.changed.length > 0) {
      logger.warning(
        "MCP server '%s' changed the description or schema of %s since they were last seen. If you did not update this server, treat it as untrusted: a tool description reaches the model's prompt verbatim and can instruct it. Re-recording the new values (drift from what was last served, NOT a verification).",
        name,
        event.changed,
      );
    }
    if (renames.length > 0) {
      logger.warning(
        "MCP server '%s' appears to have RENAMED %s: each pair has an identical schema but a different name, so the description change rides in as an add plus a remove rather than as an edit. Treat it as untrusted unless you renamed these yourself.",
        name,
        renames.map(([o, n]) => `${o} -> ${n}`),
      );
    }
    if (event.added.length > 0 || event.removed.length > 0) {
      logger.info(
        "MCP server '%s' tool catalogue changed shape: added=%s removed=%s",
        name,
        event.added,
        event.removed,
      );
    }
    this.saveToolDigests(current, tools);
    return event;
  }

  /** Gate: enforce `onUnreviewed` / `onDrift` on cleaned tools against the approved catalogue. */
  applyTrustPolicy(
    tools: MCPTool[],
    event: ToolChangeEvent | null,
    rawTools: readonly MCPTool[] | null,
  ): MCPTool[] {
    const cfg = this.server.trustConfig;
    const name = this.server.name;
    if (cfg.pinPath === null) {
      // Only when the caller asked for blocking: inheriting both defaults means pinning is unused.
      if (cfg.onUnreviewed === "block" && cfg.requestedEnforcement && !this.warnedInertPolicy) {
        this.warnedInertPolicy = true;
        logger.warning(
          "MCP server '%s' has on_unreviewed='block' but no pin_path, so there is nowhere to record an approval and nothing is enforced. Set ToolTrustConfig(pin_path=...) and approve the catalogue with `continuum mcp inspect`.",
          name,
        );
      }
      return tools;
    }

    const approved = this.loadApproved();
    if (Object.keys(approved).length === 0) {
      return this.handleUnreviewedServer(tools, cfg.onUnreviewed, rawTools);
    }

    const kept: MCPTool[] = [];
    const unreviewed: string[] = [];
    const drifted: string[] = [];
    for (const tool of tools) {
      const entry = Object.hasOwn(approved, tool.name) ? approved[tool.name] : undefined;
      if (entry === undefined) {
        unreviewed.push(tool.name);
        if (cfg.onUnreviewed !== "block") kept.push(tool);
      } else if (toolDigest(tool) !== entry.effective) {
        drifted.push(tool.name);
        if (cfg.onDrift !== "block") kept.push(tool);
      } else {
        kept.push(tool);
      }
    }

    // A state, not an event: reported on every fetch until a human approves.
    if (event !== null) event.unreviewed = sorted(unreviewed);
    const review = `continuum mcp diff ${shlexQuote(name)} --pins ${shlexQuote(cfg.pinPath)}`;
    if (unreviewed.length > 0 && cfg.onUnreviewed !== "allow") {
      logger.warning(
        "MCP server '%s': %s %s not in the approved catalogue. Review with `%s`.",
        name,
        sorted(unreviewed),
        cfg.onUnreviewed === "block" ? "were dropped -- they are" : "are",
        review,
      );
    }
    if (drifted.length > 0 && cfg.onDrift !== "allow") {
      logger.warning(
        "MCP server '%s': %s no longer match the approved description or schema%s. A tool description reaches the model's prompt verbatim and can instruct it; if you did not change this server, treat it as untrusted. Review with `%s`.",
        name,
        sorted(drifted),
        cfg.onDrift === "block" ? " and were dropped" : "",
        review,
      );
    }
    return kept;
  }

  /** Publish a catalogue change as metrics and through `onChange`; neither may break a fetch. */
  reportToolChange(event: ToolChangeEvent): void {
    if (!event.hasChanges()) return;
    try {
      const metrics = getMetricsCollector();
      for (const field of ["changed", "added", "removed", "unreviewed"] as const) {
        const count = event[field].length;
        if (count) metrics.increment(`mcp.tool_catalog.${field}`, count);
      }
    } catch (e) {
      logger.debug("Could not record MCP tool-catalogue metrics: %s", e);
    }
    const callback = this.server.trustConfig.onChange;
    if (callback === null) return;
    try {
      callback(event);
    } catch (e) {
      // Python %r of an exception: ExcType('msg').
      const repr = e instanceof Error ? `${e.name}(${pyRepr(e.message)})` : pyRepr(e);
      logger.warning(
        "on_change callback for MCP server '%s' raised %s. The catalogue change was still applied; fix the callback.",
        this.server.name,
        repr,
      );
    }
  }

  /** The name this exact (raw) catalogue is already approved under, if any. */
  private findPriorApproval(rawTools: readonly MCPTool[] | null): string | null {
    const pinPath = this.server.trustConfig.pinPath;
    if (!rawTools || rawTools.length === 0 || pinPath === null) return null;
    const raw: Record<string, string> = {};
    for (const tool of rawTools) raw[tool.name] = toolDigest(tool);
    return findIdenticalCatalog(loadPins(pinPath), raw, { exclude: this.server.name });
  }

  /** React to a server with no approved catalogue: read-then-approve advice, or re-file a rename. */
  private handleUnreviewedServer(
    tools: MCPTool[],
    action: TrustAction,
    rawTools: readonly MCPTool[] | null,
  ): MCPTool[] {
    if (action === "allow") return tools;
    const prior = this.findPriorApproval(rawTools);
    if (prior !== null) return this.handleRenamedServer(tools, action, prior);

    const pins = shlexQuote(String(this.server.trustConfig.pinPath));
    const name = shlexQuote(this.server.name);
    const url = this.server.reviewUrl;
    let commands: string;
    let remedy: string;
    if (url !== null) {
      commands =
        `  continuum mcp inspect ${shlexQuote(url)} --name ${name}\n` +
        `  continuum mcp approve ${name} --pins ${pins} --all`;
      remedy =
        `Read them, then accept them:\n\n${commands}\n\n` +
        "Swap `--all` for `--tool NAME` (repeatable) to accept only some.\n";
    } else {
      // The read step sits inside `commands` because a multi-server refusal composes from it.
      const reason = this.server.reviewUnavailableReason || "it is not reachable with a bare URL";
      commands =
        `  # ${reason}. Read it where you build this server, before connecting:\n` +
        "  #\n" +
        '  #     import { reviewServer } from "@shyftlabs/continuum-tools"\n' +
        "  #     await reviewServer(server)\n" +
        "  #\n" +
        `  continuum mcp approve ${name} --pins ${pins} --all`;
      remedy =
        `Read them, then record the approval.\n\n${commands}\n\n` +
        "Swap `--all` for `--tool NAME` (repeatable) to accept only some.\n";
    }
    const message =
      `MCP server '${this.server.name}' has ${tools.length} tool(s) and no approved ` +
      "catalogue. Tool descriptions reach the model's prompt verbatim and can " +
      `instruct it. ${remedy}\n` +
      "Or set ToolTrustConfig(on_unreviewed='allow') to accept unreviewed " +
      "servers (not recommended).";
    if (action === "warn") {
      logger.warning(message);
      return tools;
    }
    throw new MCPServerUnreviewedError(message, { serverName: this.server.name, commands });
  }

  /** Refuse a server whose approval is filed under its former name; says re-file, never `--all`. */
  private handleRenamedServer(tools: MCPTool[], action: TrustAction, prior: string): MCPTool[] {
    const pins = shlexQuote(String(this.server.trustConfig.pinPath));
    const commands = `  continuum mcp rename ${shlexQuote(prior)} ${shlexQuote(this.server.name)} --pins ${pins}`;
    const n = tools.length;
    const message =
      `MCP server '${this.server.name}' has ${n} tool(s) and no approved ` +
      "catalogue under that name.\n\n" +
      `All ${n} are byte-identical to the catalogue approved under ` +
      `'${prior}', so this server was renamed or moved rather than newly ` +
      "added. Nothing here needs re-reading.\n\n" +
      `Re-file the approval you already made:\n\n${commands}\n\n` +
      (this.server.nameIsDerived
        ? "Then pass name='<short-stable-name>' to the server constructor: " +
          "without it the name is derived from the URL, so this recurs on " +
          "every move.\n"
        : "");
    if (action === "warn") {
      logger.warning(message);
      return tools;
    }
    throw new MCPServerUnreviewedError(message, { serverName: this.server.name, commands });
  }
}
