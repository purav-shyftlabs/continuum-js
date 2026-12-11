// Ported from tests/unit/tools/test_tool_trust_store.py @ continuum 2.1.0 (fa2f7de)
// TestPinFileFormat lands with pinning (04-WP2); the classes that drive a server's list_tools
// (incl. TestDegradesRatherThanFails) port with the session servers (04-WP3).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogger, resetSettings } from "@shyftlabs/continuum-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPins,
  type MCPTool,
  PIN_FORMAT_VERSION,
  savePins,
  snapshotToolDigests,
  ToolTrustConfig,
} from "../../src/index.js";

const tmpPath = () => mkdtempSync(join(tmpdir(), "tool-trust-"));

describe("TestToolTrustConfigDefaults", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSettings();
  });

  it("test_defaults_are_block_on_unreviewed_and_warn_on_drift", () => {
    const cfg = new ToolTrustConfig();
    expect(cfg.onUnreviewed).toBe("block");
    expect(cfg.onDrift).toBe("warn");
  });

  it("test_defaults_come_from_settings", () => {
    vi.stubEnv("MCP_ON_UNREVIEWED", "allow");
    vi.stubEnv("MCP_ON_DRIFT", "block");
    resetSettings();
    expect(new ToolTrustConfig().onUnreviewed).toBe("allow");
    expect(new ToolTrustConfig().onDrift).toBe("block");
  });

  it("test_explicit_arguments_win_over_settings", () => {
    vi.stubEnv("MCP_ON_UNREVIEWED", "allow");
    resetSettings();
    expect(new ToolTrustConfig({ onUnreviewed: "block" }).onUnreviewed).toBe("block");
  });

  it("test_no_pin_path_means_no_last_seen_path", () => {
    expect(new ToolTrustConfig().lastSeenPath).toBeNull();
  });
});

describe("TestRecordPathCanBeRelocated", () => {
  it("test_defaults_to_a_sibling_of_the_pin_file", () => {
    const tmp = tmpPath();
    const cfg = new ToolTrustConfig({ pinPath: join(tmp, "approved.json") });
    expect(cfg.lastSeenPath).toBe(join(tmp, ".approved-last-seen.json"));
  });

  it("test_an_explicit_record_path_wins", () => {
    const tmp = tmpPath();
    const cfg = new ToolTrustConfig({
      pinPath: join(tmp, "ro", "approved.json"),
      recordPath: join(tmp, "rw", "record.json"),
    });
    expect(cfg.lastSeenPath).toBe(join(tmp, "rw", "record.json"));
  });

  it("test_a_record_path_works_without_a_pin_path", () => {
    // Drift across restarts is worth having even with no approval yet.
    const tmp = tmpPath();
    const cfg = new ToolTrustConfig({ recordPath: join(tmp, "record.json") });
    expect(cfg.pinPath).toBeNull();
    expect(cfg.lastSeenPath).toBe(join(tmp, "record.json"));
  });
});

const tool = (name: string, description: string, schema?: Record<string, unknown>): MCPTool => ({
  name,
  description,
  inputSchema: schema ?? { type: "object", properties: {} },
});

/** WARNING messages of continuum.tools.pinning while `fn` runs. */
function warnings(fn: () => void): string[] {
  const messages: string[] = [];
  const spy = vi
    .spyOn(getLogger("continuum.tools.pinning"), "warning")
    .mockImplementation((...a) => {
      messages.push(a.map(String).join(" "));
    });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return messages;
}

describe("TestPinFileFormat", () => {
  it("test_save_writes_a_version_and_a_servers_key", () => {
    const path = join(tmpPath(), "tool-pins.json");
    savePins(path, { srv: snapshotToolDigests("srv", [tool("a", "does a")]) });
    const raw = JSON.parse(readFileSync(path, "utf8"));
    expect(raw.version).toBe(PIN_FORMAT_VERSION);
    expect(raw.servers).toHaveProperty("srv");
  });

  it("test_round_trips", () => {
    const path = join(tmpPath(), "tool-pins.json");
    const servers = { srv: snapshotToolDigests("srv", [tool("a", "does a")]) };
    savePins(path, servers);
    expect(loadPins(path)).toEqual(servers);
  });

  it("test_entry_carries_description_and_schema_text_not_only_digests", () => {
    const path = join(tmpPath(), "tool-pins.json");
    const schema = { type: "object", properties: { q: { type: "string" } } };
    savePins(path, { srv: snapshotToolDigests("srv", [tool("a", "does a", schema)]) });
    const entry = loadPins(path).srv?.a ?? {};
    expect(entry.description).toBe("does a");
    expect(entry.inputSchema).toEqual(schema);
    expect(entry.raw && entry.effective).toBeTruthy();
  });

  it("test_missing_file_is_empty_not_an_error", () => {
    expect(loadPins(join(tmpPath(), "nope.json"))).toEqual({});
  });

  it("test_corrupt_json_degrades_with_a_warning", () => {
    const path = join(tmpPath(), "tool-pins.json");
    writeFileSync(path, "{not json", "utf8");
    const logged = warnings(() => expect(loadPins(path)).toEqual({}));
    expect(logged.some((w) => w.includes("tool-pins.json"))).toBe(true);
  });

  it("test_unknown_future_version_is_refused_rather_than_misparsed", () => {
    const path = join(tmpPath(), "tool-pins.json");
    writeFileSync(path, JSON.stringify({ version: PIN_FORMAT_VERSION + 1, servers: { srv: {} } }));
    const logged = warnings(() => expect(loadPins(path)).toEqual({}));
    expect(logged.some((w) => w.includes("version"))).toBe(true);
  });

  it("test_saving_one_server_preserves_the_others", () => {
    const path = join(tmpPath(), "tool-pins.json");
    savePins(path, { a: snapshotToolDigests("a", [tool("t", "one")]) });
    const existing = loadPins(path);
    existing.b = snapshotToolDigests("b", [tool("t", "two")]);
    savePins(path, existing);
    expect(Object.keys(loadPins(path)).sort()).toEqual(["a", "b"]);
  });

  it("test_serialization_is_deterministic", () => {
    const dir = tmpPath();
    const tools = [tool("b", "bee"), tool("a", "ay")];
    savePins(join(dir, "one.json"), { srv: snapshotToolDigests("srv", tools) });
    savePins(join(dir, "two.json"), { srv: snapshotToolDigests("srv", [...tools].reverse()) });
    expect(readFileSync(join(dir, "one.json"), "utf8")).toBe(
      readFileSync(join(dir, "two.json"), "utf8"),
    );
  });
});
