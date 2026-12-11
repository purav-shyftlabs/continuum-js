// Ported from tests/unit/tools/test_tool_pinning.py @ continuum 2.1.0 (fa2f7de)
// TestMcpInspectCommand; the other classes are ported in packages/tools/test/unit/tool-pinning.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPins, type MCPTool, savePins, snapshotToolDigests } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _cmdMcpInspect, parseArgs } from "../../src/index.js";

const served = vi.hoisted(() => ({ tools: [] as MCPTool[] }));

// _fake_inspect: stand in for a live MCP server so the CLI can be driven end-to-end.
vi.mock("@shyftlabs/continuum-tools", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  MCPServerStreamableHttp: class {
    readonly name: string;
    readonly session = { listTools: async () => ({ tools: served.tools }) };
    constructor(_params: unknown, options: { name?: string }) {
      this.name = options.name || "srv";
    }
    async connect(): Promise<void> {}
    async cleanup(): Promise<void> {}
  },
}));

const tool = (name: string, description: string): MCPTool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
});
const tmpPath = () => mkdtempSync(join(tmpdir(), "cli-inspect-"));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("TestMcpInspectCommand", () => {
  it("test_parser_exposes_mcp_inspect", () => {
    expect(parseArgs(["mcp", "inspect", "http://localhost:8931/mcp"]).url).toBe(
      "http://localhost:8931/mcp",
    );
  });

  it("test_accepts_a_pin_output_path", () => {
    const args = parseArgs(["mcp", "inspect", "http://x/mcp", "--write-pins", "pins.json"]);
    expect(args.writePins).toBe("pins.json");
  });

  it("test_written_pins_are_readable_by_load_pins", async () => {
    // The CLI writes the approved catalogue; the runtime reads it. A format disagreement would
    // mean review produces a file the agent silently ignores.
    const path = join(tmpPath(), "pins.json");
    served.tools = [tool("get_data", "Fine.")];
    const args = parseArgs([
      "mcp",
      "inspect",
      "http://x/mcp",
      "--name",
      "srv",
      "--write-pins",
      path,
    ]);
    expect(await _cmdMcpInspect(args)).toBe(0);
    expect(Object.keys(loadPins(path).srv ?? {})).toContain("get_data");
  });

  it("test_writing_one_server_leaves_another_alone", async () => {
    const path = join(tmpPath(), "pins.json");
    savePins(path, { other: snapshotToolDigests("other", [tool("x", "X.")]) });
    served.tools = [tool("get_data", "Fine.")];
    const args = parseArgs([
      "mcp",
      "inspect",
      "http://x/mcp",
      "--name",
      "srv",
      "--write-pins",
      path,
    ]);
    await _cmdMcpInspect(args);
    expect(new Set(Object.keys(loadPins(path)))).toEqual(new Set(["other", "srv"]));
  });
});

// TS-only regression: --write-pins merges like Python's `existing[name] = ...` for any server name,
// "__proto__" and other Object.prototype names included (save_pins sorts the keys).
describe("McpInspectWritePinsServerNames", () => {
  const protoNames = Object.getOwnPropertyNames(Object.prototype);
  const serverName = fc.oneof(fc.constantFrom(...protoNames), fc.stringMatching(/^[a-z]{1,6}$/));

  it("write_pins_sets_an_own_key_for_any_name", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(serverName, { maxLength: 4 }),
        serverName,
        async (others, name) => {
          const path = join(tmpPath(), "pins.json");
          const seeded: Record<string, ReturnType<typeof snapshotToolDigests>> = {};
          for (const o of others) {
            Object.defineProperty(seeded, o, {
              value: snapshotToolDigests(o, [tool("x", "X.")]),
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          savePins(path, seeded);
          served.tools = [tool("get_data", "Fine.")];
          const args = parseArgs([
            "mcp",
            "inspect",
            "http://x/mcp",
            "--name",
            name,
            "--write-pins",
            path,
          ]);
          expect(await _cmdMcpInspect(args)).toBe(0);
          const pins = loadPins(path);
          expect(new Set(Object.keys(pins))).toEqual(new Set([...others, name]));
          expect(Object.keys(pins[name] ?? {})).toEqual(["get_data"]);
        },
      ),
      { numRuns: 25 },
    );
  });
});
