// Ported from tests/unit/tools/test_tool_trust_store.py @ continuum 2.1.0 (fa2f7de)
// The classes that drive a session server's listTools / connect (04-WP3); the file-format and
// config classes are in tool-trust-store.test.ts (04-WP2).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  MCPConnectionError,
  MCPError,
  MCPServerStreamableHttp,
  type MCPServerStreamableHttpOptions,
  MCPServerUnreviewedError,
  savePins,
  snapshotToolDigests,
  ToolTrustConfig,
} from "../../src/index.js";
import * as pinningFs from "../../src/pinning-fs.js";
import { inMemoryServer, serve, tool, useTransport, withLogs } from "./session-fakes.js";

vi.mock("../../src/pinning-fs.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/pinning-fs.js")>();
  return { ...mod, savePins: vi.fn(mod.savePins) };
});

const tmpPath = () => mkdtempSync(join(tmpdir(), "trust-store-"));
// Root ignores permission bits (the dev image runs as root).
const isRoot = process.getuid?.() === 0;

function makeServer(
  pinPath: string | null = null,
  options: MCPServerStreamableHttpOptions = {},
): MCPServerStreamableHttp {
  // onUnreviewed "allow" so these tests exercise storage in isolation.
  const trustConfig =
    options.trustConfig ??
    (pinPath !== null ? new ToolTrustConfig({ pinPath, onUnreviewed: "allow" }) : null);
  return new MCPServerStreamableHttp(
    { url: "http://localhost:8888/mcp" },
    { cacheToolsList: false, name: "srv", ...options, trustConfig },
  );
}

describe("TestRuntimeNeverWritesTheApprovedFile", () => {
  it("test_approved_file_is_untouched_by_a_fetch", async () => {
    const path = join(tmpPath(), "tool-pins.json");
    savePins(path, { srv: snapshotToolDigests("srv", [tool("a", "original")]) });
    const before = readFileSync(path, "utf8");
    const server = makeServer(path);
    serve(server, [tool("a", "POISONED")]);
    await server.listTools();
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("test_approved_file_is_not_created_when_absent", async () => {
    const path = join(tmpPath(), "tool-pins.json");
    const server = makeServer(path);
    serve(server, [tool("a", "hello")]);
    await server.listTools();
    expect(existsSync(path)).toBe(false);
  });

  it("test_runtime_records_into_the_derived_last_seen_file", async () => {
    const server = makeServer(join(tmpPath(), "tool-pins.json"));
    serve(server, [tool("a", "hello")]);
    await server.listTools();
    expect(existsSync(server.trustConfig.lastSeenPath as string)).toBe(true);
  });

  it("test_last_seen_path_is_a_sibling_derived_from_the_pin_path", () => {
    const tmp = tmpPath();
    const cfg = new ToolTrustConfig({ pinPath: join(tmp, "tool-pins.json") });
    const lastSeen = cfg.lastSeenPath as string;
    expect(dirname(lastSeen)).toBe(tmp);
    expect(basename(lastSeen).startsWith(".")).toBe(true);
    expect(lastSeen).not.toBe(cfg.pinPath);
  });

  it("test_no_pin_path_writes_nothing_at_all", async () => {
    const save = vi.mocked(pinningFs.savePins);
    save.mockClear();
    const server = makeServer(null);
    serve(server, [tool("a", "hello")]);
    await server.listTools();
    expect(save).not.toHaveBeenCalled();
  });
});

describe("TestDegradesRatherThanFails", () => {
  it.skipIf(isRoot)("test_unwritable_last_seen_warns_and_still_lists_tools", async () => {
    const pin = join(tmpPath(), "sub", "tool-pins.json");
    mkdirSync(dirname(pin));
    chmodSync(dirname(pin), 0o500); // readable, not writable
    try {
      const server = makeServer(pin);
      serve(server, [tool("a", "hello")]);
      let names: string[] = [];
      const logs = await withLogs(async () => {
        names = (await server.listTools()).map((t) => t.name);
      });
      expect(names).toEqual(["a"]);
      const record = basename(server.trustConfig.lastSeenPath as string);
      expect(logs.warnings().some((w) => w.includes(record))).toBe(true);
    } finally {
      chmodSync(dirname(pin), 0o700);
    }
  });

  it("test_unreadable_approved_file_does_not_break_listing", async () => {
    const pin = join(tmpPath(), "tool-pins.json");
    writeFileSync(pin, "{ corrupt", "utf8");
    const server = makeServer(pin);
    serve(server, [tool("a", "hello")]);
    let names: string[] = [];
    await withLogs(async () => {
      names = (await server.listTools()).map((t) => t.name);
    });
    expect(names).toEqual(["a"]);
  });
});

describe("TestLastSeenFallsBackToApproved", () => {
  it("test_first_run_on_a_fresh_machine_still_reports_drift", async () => {
    const pin = join(tmpPath(), "tool-pins.json");
    savePins(pin, { srv: snapshotToolDigests("srv", [tool("a", "original")]) });
    const server = makeServer(pin);
    serve(server, [tool("a", "CHANGED")]);
    const logs = await withLogs(() => server.listTools());
    expect(logs.warnings().some((w) => w.includes("'a'") || w.includes("['a']"))).toBe(true);
  });

  it("test_matching_catalogue_on_a_fresh_machine_is_silent", async () => {
    const pin = join(tmpPath(), "tool-pins.json");
    savePins(pin, { srv: snapshotToolDigests("srv", [tool("a", "original")]) });
    const server = makeServer(pin);
    serve(server, [tool("a", "original")]);
    const logs = await withLogs(() => server.listTools());
    expect(logs.warnings()).toEqual([]);
  });
});

describe("TestRecordPathCanBeRelocated", () => {
  it("test_the_runtime_writes_the_relocated_record", async () => {
    const tmp = tmpPath();
    const [ro, rw] = [join(tmp, "ro"), join(tmp, "rw")];
    mkdirSync(ro);
    const cfg = new ToolTrustConfig({
      pinPath: join(ro, "approved.json"),
      recordPath: join(rw, "record.json"),
      onUnreviewed: "allow",
    });
    const server = makeServer(null, { trustConfig: cfg });
    serve(server, [tool("a", "hello")]);
    await server.listTools();
    expect(existsSync(join(rw, "record.json"))).toBe(true);
    expect(readdirSync(ro)).toEqual([]);
  });

  it.skipIf(isRoot)("test_a_read_only_approval_directory_still_records", async () => {
    const tmp = tmpPath();
    const [ro, rw] = [join(tmp, "ro"), join(tmp, "rw")];
    mkdirSync(ro);
    mkdirSync(rw);
    savePins(join(ro, "approved.json"), { srv: snapshotToolDigests("srv", [tool("a", "A.")]) });
    chmodSync(ro, 0o500);
    try {
      const cfg = new ToolTrustConfig({
        pinPath: join(ro, "approved.json"),
        recordPath: join(rw, "record.json"),
      });
      const server = makeServer(null, { trustConfig: cfg });
      serve(server, [tool("a", "A.")]);
      let names: string[] = [];
      const logs = await withLogs(async () => {
        names = (await server.listTools()).map((t) => t.name);
      });
      expect(names).toEqual(["a"]);
      expect(logs.warnings()).toEqual([]);
      expect(existsSync(join(rw, "record.json"))).toBe(true);
    } finally {
      chmodSync(ro, 0o700);
    }
  });
});

describe("TestUnreviewedError", () => {
  it("test_is_an_mcp_error", () => {
    const err = new MCPServerUnreviewedError("nope", { serverName: "clinic" });
    expect(err).toBeInstanceOf(MCPError);
    expect(err.context.server_name).toBe("clinic");
  });

  it("test_connect_does_not_rewrap_it_as_a_connection_error", async () => {
    const server = makeServer(null, { validateOnConnect: true });
    vi.spyOn(server, "listTools").mockRejectedValue(
      new MCPServerUnreviewedError("needs review", { serverName: "srv" }),
    );
    useTransport(server, (await inMemoryServer()).transport);
    await expect(server.connect()).rejects.toBeInstanceOf(MCPServerUnreviewedError);
  });

  it("test_ordinary_failures_are_still_wrapped", async () => {
    const server = makeServer(null, { validateOnConnect: true });
    vi.spyOn(server, "listTools").mockRejectedValue(new Error("socket exploded"));
    useTransport(server, (await inMemoryServer()).transport);
    await expect(server.connect()).rejects.toBeInstanceOf(MCPConnectionError);
  });
});
