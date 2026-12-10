// Ported from tests/unit/tools/test_tool_pinning.py @ continuum 2.1.0 (fa2f7de)
// TestMcpInspectCommand; the other classes are ported in packages/tools/test/unit/tool-pinning.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPins, type MCPTool, savePins, snapshotToolDigests } from "@continuum/tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _cmdMcpInspect, parseArgs } from "../../src/index.js";

const served = vi.hoisted(() => ({ tools: [] as MCPTool[] }));

// _fake_inspect: stand in for a live MCP server so the CLI can be driven end-to-end.
vi.mock("@continuum/tools", async (importOriginal) => ({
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
