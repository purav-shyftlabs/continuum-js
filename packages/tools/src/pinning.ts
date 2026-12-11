// Port of continuum/tools/pinning.py (pure half): human review of MCP tool catalogues (security
// finding F3). Edge-safe; the pin-file I/O (loadPins, savePins, approveTools, renameServer,
// reviewServer) lives in pinning-fs.ts.
import {
  compareCodePoints,
  pyDeepEqual,
  pyJsonDumps,
  pyLen,
  pyRepr,
} from "@shyftlabs/continuum-core";
import { stripHiddenChars } from "@shyftlabs/continuum-llm";
import { cleanTool, exactInputSchema, toolDigest } from "./hardening.js";
import { buildNamespacedToolName } from "./naming.js";
import type { MCPTool } from "./types.js";

const DIGEST_PREVIEW = 12;
const RULE = "─".repeat(72);

/**
 * On-disk schema version for pin files. A version field turns "guess the shape" into "refuse to
 * read what you don't understand".
 */
export const PIN_FORMAT_VERSION = 1;

/** One tool's pin entry: `raw` and `effective` digests plus the reviewed `description`/`inputSchema`. */
export type PinEntry = Record<string, unknown>;
/** Tool name to pin entry, for one server. */
export type ServerPins = Record<string, PinEntry>;

/** `Object.hasOwn` over a pin map (tool names are remote input: never touch the prototype). */
const has = (o: object, k: string): boolean => Object.hasOwn(o, k);
const sortedNames = (names: Iterable<string>): string[] =>
  [...new Set(names)].sort(compareCodePoints);

/**
 * Map tool name to its pin entry: two digests plus the reviewed text.
 *
 * `raw` is over the bytes exactly as the server sent them (what the drift tripwire compares);
 * `effective` is over the catalogue after {@link cleanTool} stripped invisible characters (what
 * the pinning gate compares). `description` and `inputSchema` are stored because a digest records
 * *that* something changed and never *what*.
 */
export function snapshotToolDigests(_serverName: string, tools: readonly MCPTool[]): ServerPins {
  return Object.fromEntries(
    tools.map((tool) => [
      tool.name,
      {
        raw: toolDigest(tool),
        effective: toolDigest(cleanTool(tool)),
        description: tool.description || "",
        inputSchema: exactInputSchema(tool) || {},
      },
    ]),
  );
}

/**
 * One tool's difference between the approved catalogue and a later one. Carries the full entries,
 * not just a verdict: the point of the diff is that a person reads the text and decides. `approved`
 * is null for a tool that appeared after review; `current` is null for one that vanished.
 */
export class ToolDiff {
  constructor(
    readonly name: string,
    readonly status: "changed" | "added" | "removed",
    readonly approved: PinEntry | null,
    readonly current: PinEntry | null,
  ) {}

  /**
   * Every character of this entry a reviewer is asked to judge: the description and the schema,
   * serialised with `ensure_ascii=False` (escaping would hide the very characters being counted).
   */
  static reviewableText(entry: PinEntry | null): string {
    if (entry === null) return "";
    const schema = pyJsonDumps(has(entry, "inputSchema") ? entry.inputSchema : {}, {
      sortKeys: true,
      ensureAscii: false,
    });
    const description = entry.description;
    return (typeof description === "string" ? description : "") + schema;
  }

  /**
   * How many invisible characters this change adds, across the description *and* the schema.
   * Reported rather than silently cleaned: it is the single strongest signal a server is hostile.
   */
  get hiddenCharDelta(): number {
    const hidden = (t: string): number => pyLen(t) - pyLen(stripHiddenChars(t));
    return (
      hidden(ToolDiff.reviewableText(this.current)) - hidden(ToolDiff.reviewableText(this.approved))
    );
  }
}

/**
 * Compare an approved catalogue against a later one. Returns only the differences, sorted by tool
 * name. Comparison is over the `raw` digest, so adding or removing invisible characters cannot slip
 * past.
 */
export function diffCatalogs(approved: ServerPins, current: ServerPins): ToolDiff[] {
  const diffs: ToolDiff[] = [];
  for (const name of sortedNames([...Object.keys(approved), ...Object.keys(current)])) {
    const before = has(approved, name) ? (approved[name] as PinEntry) : null;
    const after = has(current, name) ? (current[name] as PinEntry) : null;
    if (before === null) diffs.push(new ToolDiff(name, "added", null, after));
    else if (after === null) diffs.push(new ToolDiff(name, "removed", before, null));
    else if (!pyDeepEqual(before.raw ?? null, after.raw ?? null)) {
      diffs.push(new ToolDiff(name, "changed", before, after));
    }
  }
  return diffs;
}

/** Python `str.splitlines()`: every Unicode line boundary, no trailing empty line. */
export function pySplitlines(text: string): string[] {
  if (text === "") return [];
  // biome-ignore lint/suspicious/noControlCharactersInRegex: str.splitlines() breaks on \v, \f and \x1c-\x1e
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Python `shlex.quote`. */
export function shlexQuote(s: string): string {
  if (s === "") return "''";
  if (!/[^\w@%+=:,./-]/.test(s)) return s;
  return `'${s.replaceAll("'", `'"'"'`)}'`;
}

/** Render a description with every line inside the +/- gutter, so an appended payload cannot sit flush-left. */
function gutter(marker: string, description: unknown): string[] {
  const text =
    typeof description === "string" ? description : description ? pyRepr(description) : "";
  const lines = pySplitlines(text || "(no description)");
  return (lines.length > 0 ? lines : [""]).map((line) => `  ${marker} ${line}`);
}

/**
 * Render differences for a person to read and act on. `pinPath` is echoed into the suggested
 * approve commands, so the remedy targets the file just read.
 */
export function formatCatalogDiff(
  serverName: string,
  diffs: readonly ToolDiff[],
  pinPath: string | null = null,
): string {
  if (diffs.length === 0) {
    return `Server '${serverName}': no differences from the approved catalogue.`;
  }
  const out = [`Server '${serverName}' — ${diffs.length} unreviewed difference(s)`, ""];
  for (const diff of diffs) {
    out.push(RULE);
    let header = `${diff.name}   [${diff.status}]`;
    const delta = diff.hiddenCharDelta;
    if (delta > 0) header += `   *** ${delta} hidden character(s) added ***`;
    out.push(header, "");
    if (diff.approved !== null) out.push(...gutter("-", diff.approved.description));
    if (diff.current !== null) out.push(...gutter("+", diff.current.description));
    if (diff.approved !== null && diff.current !== null) {
      const before = diff.approved.inputSchema;
      const after = diff.current.inputSchema;
      if (!pyDeepEqual(before ?? null, after ?? null)) {
        out.push("");
        out.push(`  - schema: ${pyJsonDumps(before, { sortKeys: true })}`);
        out.push(`  + schema: ${pyJsonDumps(after, { sortKeys: true })}`);
      }
    }
  }
  out.push(RULE, "", "Approve the changes you have read and accept:");
  // Quoted: an auto-derived server name contains ": " and a pin path can hold a space.
  const pins = pinPath !== null ? ` --pins ${shlexQuote(pinPath)}` : "";
  const name = shlexQuote(serverName);
  out.push(`  continuum mcp approve ${name}${pins} --tool NAME`);
  out.push(`  continuum mcp approve ${name}${pins} --all`);
  return out.join("\n");
}

/**
 * A server name in `pins` holding exactly this catalogue (all-or-nothing, over `raw` digests), so
 * the refusal can say *re-file it* instead of *re-read it*. Anything short of an exact match is null.
 */
export function findIdenticalCatalog(
  pins: Record<string, ServerPins>,
  currentRaw: Record<string, string>,
  options: { exclude: string },
): string | null {
  const wanted = Object.keys(currentRaw);
  for (const [name, entry] of Object.entries(pins)) {
    const tools = Object.keys(entry);
    if (name === options.exclude || tools.length !== wanted.length) continue;
    if (!wanted.every((t) => has(entry, t))) continue;
    if (wanted.every((t) => pyDeepEqual((entry[t] as PinEntry).raw ?? null, currentRaw[t]))) {
      return name;
    }
  }
  return null;
}

/** Collect `path: description` lines from a JSON Schema (parameter descriptions are an injection surface). */
function formatSchemaDescriptions(node: unknown, path = ""): string[] {
  const lines: string[] = [];
  if (Array.isArray(node)) {
    for (const item of node) lines.push(...formatSchemaDescriptions(item, path));
  } else if (node !== null && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (typeof obj.description === "string" && path) lines.push(`${path}: ${obj.description}`);
    for (const [key, value] of Object.entries(obj)) {
      if (key === "description") continue;
      const child = key === "properties" ? path : path ? `${path}.${key}` : key;
      lines.push(...formatSchemaDescriptions(value, child));
    }
  }
  return lines;
}

/**
 * Render a catalogue for human review. Descriptions are shown in full; invisible characters are
 * *reported* (count and visible text), never silently removed.
 */
export function formatToolCatalog(serverName: string, tools: readonly MCPTool[]): string {
  if (tools.length === 0) return `Server '${serverName}': no tools reported.`;

  const out = [
    `Server '${serverName}' — ${tools.length} tool(s)`,
    "",
    "Read every description below before trusting this server. Text here reaches",
    "the model's prompt verbatim and instructs it; a poisoned tool keeps an",
    "innocent-looking name.",
    "",
  ];
  for (const tool of tools) {
    const description = tool.description || "";
    out.push(RULE);
    out.push(`${tool.name}   [digest ${toolDigest(tool).slice(0, DIGEST_PREVIEW)}]`);
    // Both LLM-facing forms: which one policies match depends on namespace_tools.
    out.push("  policy resource:");
    const namespaced = buildNamespacedToolName(serverName, tool.name);
    out.push(`    tool:${namespaced}   (namespace_tools=True, the default)`);
    const pad = " ".repeat(Math.max(1, pyLen(namespaced) - pyLen(tool.name)));
    out.push(`    tool:${tool.name}${pad}   (namespace_tools=False)`);
    out.push("", `  ${description || "(no description)"}`);

    const paramLines = formatSchemaDescriptions(tool.inputSchema || {});
    if (paramLines.length > 0) {
      out.push("", "  Parameters:", ...paramLines.map((line) => `    ${line}`));
    }

    // Counted over the description AND the parameter descriptions: a payload hides in either.
    const sources = [description, ...paramLines];
    const removed = sources.reduce((n, t) => n + pyLen(t) - pyLen(stripHiddenChars(t)), 0);
    if (removed) {
      out.push("");
      out.push(`  *** WARNING: ${removed} hidden/invisible character(s) in this tool. ***`);
      out.push("  These are readable by the model but not by you. Treat this server");
      out.push("  as hostile unless you can explain them.");
      for (const text of sources) {
        const visible = stripHiddenChars(text);
        if (visible !== text) out.push(`  Visible text only: ${pyRepr(visible)}`);
      }
    }
  }
  out.push(RULE);
  return out.join("\n");
}
