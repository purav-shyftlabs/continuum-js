// Ported from tests/unit/tools/test_tool_catalog_review.py @ continuum 2.1.0 (fa2f7de)
// The CLI wrapper classes (`continuum mcp diff/approve/rename`); the library classes are ported in
// packages/tools/test/unit/tool-catalog-review.test.ts (04-WP2).
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadPins,
  type MCPTool,
  type ServerPins,
  savePins,
  snapshotToolDigests,
  ToolTrustConfig,
} from "@shyftlabs/continuum-tools";
import type { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import {
  _cmdMcpApprove,
  _cmdMcpDiff,
  _cmdMcpRename,
  buildParser,
  parseArgs,
} from "../../src/index.js";

const tmpPath = () => mkdtempSync(join(tmpdir(), "cli-review-"));
const tool = (name: string, description: string): MCPTool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
});
const pins = (...tools: MCPTool[]): ServerPins => snapshotToolDigests("srv", tools);
const parse = (argv: string[]) => parseArgs(argv);
// Root ignores chmod, so the read-only cases cannot fail there.
const isRoot = process.getuid?.() === 0;

/** capsys: what the command printed to stdout and stderr. */
function capsys() {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const text = (spy: typeof out) => spy.mock.calls.map((c) => c.join(" ")).join("\n");
  return { out: () => text(out), err: () => text(err) };
}

/** Write the runtime's record file that sits alongside `pinPath`. */
function cfgLastSeen(pinPath: string, servers: Record<string, ServerPins>): void {
  savePins(new ToolTrustConfig({ pinPath }).lastSeenPath as string, servers);
}

describe("TestDiffCommand", () => {
  it("test_parses", () => {
    const args = parse(["mcp", "diff", "clinic", "--pins", "p.json"]);
    expect([args.server, args.pins]).toEqual(["clinic", "p.json"]);
  });

  it("test_reports_differences_and_exits_nonzero", () => {
    const io = capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { clinic: pins(tool("a", "Original.")) });
    cfgLastSeen(pin, { clinic: pins(tool("a", "Poisoned.")) });

    expect(_cmdMcpDiff(parse(["mcp", "diff", "clinic", "--pins", pin]))).toBe(1);
    expect(io.out()).toContain("Poisoned.");
  });

  it("test_clean_catalogue_exits_zero", () => {
    capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { clinic: pins(tool("a", "A.")) });
    cfgLastSeen(pin, { clinic: pins(tool("a", "A.")) });
    expect(_cmdMcpDiff(parse(["mcp", "diff", "clinic", "--pins", pin]))).toBe(0);
  });

  it("test_finding_neither_file_is_not_reported_as_clean", () => {
    // A wrong --pins path must not read as "nothing to worry about".
    const io = capsys();
    const missing = join(tmpPath(), "nowhere", "tool-pins.json");
    const rc = _cmdMcpDiff(parse(["mcp", "diff", "clinic", "--pins", missing]));
    expect(rc, "neither clean (0) nor drifted (1) -- this is a configuration problem").toBe(2);
    expect(io.out(), "name the path that was searched").toContain(missing);
  });

  it("test_no_record_yet_is_explained_not_crashed_on", () => {
    const io = capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { clinic: pins(tool("a", "A.")) });
    expect(_cmdMcpDiff(parse(["mcp", "diff", "clinic", "--pins", pin]))).toBe(0);
    expect(io.out().toLowerCase()).toContain("not been observed");
  });
});

describe("TestRelocatedRecord", () => {
  it("test_diff_accepts_a_record_path", () => {
    expect(parse(["mcp", "diff", "clinic", "--record", "/var/lib/app/rec.json"]).record).toBe(
      "/var/lib/app/rec.json",
    );
  });

  it("test_diff_reads_the_relocated_record", () => {
    const io = capsys();
    const dir = tmpPath();
    const pin = join(dir, "ro", "approved.json");
    const rec = join(dir, "rw", "record.json");
    savePins(pin, { clinic: pins(tool("a", "Original.")) });
    savePins(rec, { clinic: pins(tool("a", "Poisoned.")) });

    expect(_cmdMcpDiff(parse(["mcp", "diff", "clinic", "--pins", pin, "--record", rec]))).toBe(1);
    expect(io.out()).toContain("Poisoned.");
  });

  it.skipIf(isRoot)("test_approving_a_read_only_approval_explains_itself", () => {
    const io = capsys();
    const dir = tmpPath();
    const pin = join(dir, "approved.json");
    const rec = join(dir, "record.json");
    savePins(pin, { clinic: pins(tool("a", "Original.")) });
    savePins(rec, { clinic: pins(tool("a", "Reviewed.")) });
    chmodSync(pin, 0o444);
    try {
      const argv = ["mcp", "approve", "clinic", "--all", "--pins", pin, "--record", rec];
      expect(_cmdMcpApprove(parse(argv))).toBe(1);
      const err = io.err();
      expect(
        err.toLowerCase().includes("read-only") || err.toLowerCase().includes("permission"),
      ).toBe(true);
      expect(err).toContain(pin);
    } finally {
      chmodSync(pin, 0o644);
    }
  });

  it("test_approve_reads_the_relocated_record", () => {
    capsys();
    const dir = tmpPath();
    const pin = join(dir, "ro", "approved.json");
    const rec = join(dir, "rw", "record.json");
    savePins(pin, { clinic: pins(tool("a", "Original.")) });
    savePins(rec, { clinic: pins(tool("a", "Reviewed.")) });

    const argv = ["mcp", "approve", "clinic", "--all", "--pins", pin, "--record", rec];
    expect(_cmdMcpApprove(parse(argv))).toBe(0);
    expect(loadPins(pin).clinic?.a?.description).toBe("Reviewed.");
  });
});

describe("TestApproveCommand", () => {
  it("test_parses_repeated_tool_flags", () => {
    expect(parse(["mcp", "approve", "clinic", "--tool", "a", "--tool", "b"]).tool).toEqual([
      "a",
      "b",
    ]);
  });

  it("test_requires_an_explicit_selection", () => {
    // Neither --tool nor --all must not silently mean "approve everything".
    const io = capsys();
    const pin = join(tmpPath(), "pins.json");
    cfgLastSeen(pin, { clinic: pins(tool("a", "A.")) });
    expect(_cmdMcpApprove(parse(["mcp", "approve", "clinic", "--pins", pin]))).toBe(2);
    expect(io.err()).toContain("--tool");
  });

  it("test_approves_a_single_tool_from_the_record", () => {
    capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { clinic: pins(tool("a", "Old."), tool("b", "Old.")) });
    cfgLastSeen(pin, { clinic: pins(tool("a", "New."), tool("b", "Poisoned.")) });

    const rc = _cmdMcpApprove(parse(["mcp", "approve", "clinic", "--tool", "a", "--pins", pin]));
    const stored = loadPins(pin).clinic;
    expect(rc).toBe(0);
    expect(stored?.a?.description).toBe("New.");
    expect(stored?.b?.description).toBe("Old.");
  });

  it("test_all_approves_every_difference", () => {
    capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { clinic: pins(tool("a", "Old.")) });
    cfgLastSeen(pin, { clinic: pins(tool("a", "New."), tool("b", "B.")) });
    _cmdMcpApprove(parse(["mcp", "approve", "clinic", "--all", "--pins", pin]));
    expect(new Set(Object.keys(loadPins(pin).clinic ?? {}))).toEqual(new Set(["a", "b"]));
  });

  it("test_a_missing_record_suggests_checking_the_path", () => {
    const io = capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { clinic: pins(tool("a", "A.")) }); // approved, but no record

    const rc = _cmdMcpApprove(parse(["mcp", "approve", "clinic", "--all", "--pins", pin]));
    const err = io.err();
    expect(rc).toBe(1);
    expect(err.includes("--pins") || err.includes("--record"), "point at the likely cause").toBe(
      true,
    );
    expect(err, "no placeholder anyone has to substitute").not.toContain(" URL ");
  });

  it("test_nothing_observed_yet_is_an_error_not_an_empty_approval", () => {
    const io = capsys();
    const pin = join(tmpPath(), "pins.json");
    expect(_cmdMcpApprove(parse(["mcp", "approve", "clinic", "--all", "--pins", pin]))).toBe(1);
    expect(existsSync(pin)).toBe(false);
    expect(io.err().toLowerCase()).toContain("no record");
  });
});

describe("TestDocumentedCommandsAreReal", () => {
  // Every command string the SDK prints must actually work.
  const mcpSubcommands = (): Map<string, Command> => {
    const mcp = buildParser().commands.find((c) => c.name() === "mcp");
    return new Map((mcp?.commands ?? []).map((c) => [c.name(), c]));
  };

  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) return name === "node_modules" ? [] : sources(p);
      return p.endsWith(".ts") ? [readFileSync(p, "utf8")] : [];
    });

  it("test_every_flag_mentioned_in_source_messages_exists", () => {
    const packages = fileURLToPath(new URL("../../../", import.meta.url));
    const source = readdirSync(packages)
      .map((p) => join(packages, p, "src"))
      .filter((p) => existsSync(p))
      .flatMap(sources)
      .join("\n");
    // Every flag in the segment, not just the first.
    const referenced = new Set<string>();
    for (const [, command, tail] of source.matchAll(/continuum mcp (\w+)([^`"\n]*)/g)) {
      for (const [flag] of (tail ?? "").matchAll(/--[a-z-]+/g))
        referenced.add(`${command} ${flag}`);
    }
    expect(referenced.size, "no documented commands found -- has the scan broken?").toBeGreaterThan(
      0,
    );
    expect(referenced.has("inspect --write-pins"), "scan missed a known reference").toBe(true);

    const subcommands = mcpSubcommands();
    for (const entry of [...referenced].sort()) {
      const [command = "", flag] = entry.split(" ");
      const sub = subcommands.get(command);
      expect(sub, `\`continuum mcp ${command}\` does not exist`).toBeDefined();
      const known = new Set(
        (sub?.options ?? []).flatMap((o) => [o.short, o.long]).concat(["-h", "--help"]),
      );
      expect(known.has(flag), `\`continuum mcp ${command}\` has no ${flag}`).toBe(true);
    }
  });
});

describe("TestRenameCommand", () => {
  // A move, not an approval: the entries are unchanged, so nothing needs re-reading.
  const rename = (pin: string, oldName = "old", newName = "new") =>
    _cmdMcpRename(parse(["mcp", "rename", oldName, newName, "--pins", pin]));

  it("test_moves_the_entry_and_clears_the_old_key", () => {
    capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { old: pins(tool("a", "A."), tool("b", "B.")) });
    const rc = rename(pin);
    const stored = loadPins(pin);
    expect(rc).toBe(0);
    expect(Object.hasOwn(stored, "old")).toBe(false);
    expect(Object.keys(stored.new ?? {}).sort()).toEqual(["a", "b"]);
  });

  it("test_the_entries_are_copied_verbatim", () => {
    capsys();
    const pin = join(tmpPath(), "pins.json");
    const before = pins(tool("a", "A."));
    savePins(pin, { old: before });
    rename(pin);
    expect(loadPins(pin).new).toEqual(before);
  });

  it("test_other_servers_are_untouched", () => {
    capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { old: pins(tool("a", "A.")), keep: pins(tool("z", "Z.")) });
    rename(pin);
    expect(Object.keys(loadPins(pin)).sort()).toEqual(["keep", "new"]);
  });

  it("test_unknown_source_fails_without_writing", () => {
    const io = capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { keep: pins(tool("z", "Z.")) });
    expect(rename(pin, "ghost")).toBe(1);
    expect(io.err()).toContain("ghost");
    expect(Object.keys(loadPins(pin))).toEqual(["keep"]);
  });

  it("test_refuses_to_overwrite_an_existing_approval", () => {
    capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { old: pins(tool("a", "A.")), new: pins(tool("b", "B.")) });
    expect(rename(pin)).toBe(1);
    expect(Object.keys(loadPins(pin).new ?? {})).toEqual(["b"]);
    expect(Object.keys(loadPins(pin).old ?? {})).toEqual(["a"]);
  });

  it.skipIf(isRoot)("test_reports_a_read_only_approval_plainly", () => {
    const io = capsys();
    const pin = join(tmpPath(), "pins.json");
    savePins(pin, { old: pins(tool("a", "A.")) });
    chmodSync(pin, 0o444);
    let rc: number;
    try {
      rc = rename(pin);
    } finally {
      chmodSync(pin, 0o644);
    }
    expect(rc).toBe(1);
    expect(io.err().toLowerCase()).toContain("read-only");
  });

  it("test_missing_pin_file_is_not_a_traceback", () => {
    const io = capsys();
    const pin = join(tmpPath(), "absent.json");
    expect(rename(pin)).toBe(1);
    expect(io.err()).toContain("old");
  });
});
