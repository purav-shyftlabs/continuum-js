// Ported from tests/unit/tools/test_mcp_util.py @ continuum 2.1.0 (fa2f7de)
// TestDerivedNameWarning and TestDerivedNameWarningWhenPinning (04-WP4).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type MCPServer, MCPUtil, ToolExecutor, ToolTrustConfig } from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";
import { captureLogs } from "./session-fakes.js";

const DERIVED = "streamable_http: http://localhost:8890/mcp";
const fakeTool = {
  name: "get_data",
  description: "Get some data.",
  inputSchema: { type: "object", properties: {} },
};
const tmpPins = () => join(mkdtempSync(join(tmpdir(), "derived-")), "tool-pins.json");

/** WARNING messages of continuum.tools.util while `fn` runs. */
async function utilWarnings(fn: () => Promise<unknown>): Promise<string[]> {
  const logs = captureLogs(["continuum.tools.util"]);
  try {
    await fn();
  } finally {
    logs.stop();
  }
  return logs.warnings();
}

const registry = (server: MCPServer, namespaceTools: boolean) =>
  new ToolExecutor({ toolRegistry: new Map([[server, null]]), namespaceTools });

describe("TestDerivedNameWarning", () => {
  const server = (derived: boolean, name = DERIVED) =>
    fakeServer(name, [], {
      nameIsDerived: derived,
      listTools: vi.fn(async () => [fakeTool]),
      connect: vi.fn(async () => {}),
    });

  it("test_warns_when_namespacing_an_auto_derived_name", async () => {
    const s = server(true);
    const warnings = await utilWarnings(() =>
      MCPUtil.getFunctionTools(s, { namespaceTools: true }),
    );
    expect(warnings.some((m) => m.includes("name="))).toBe(true);
  });

  it("test_no_warning_when_the_name_was_supplied", async () => {
    const s = server(false, "shop");
    expect(await utilWarnings(() => MCPUtil.getFunctionTools(s, { namespaceTools: true }))).toEqual(
      [],
    );
  });

  it("test_no_warning_when_namespacing_is_off", async () => {
    const s = server(true);
    expect(
      await utilWarnings(() => MCPUtil.getFunctionTools(s, { namespaceTools: false })),
    ).toEqual([]);
  });

  it("test_warns_only_once_per_server", async () => {
    const s = server(true);
    const warnings = await utilWarnings(async () => {
      await MCPUtil.getFunctionTools(s, { namespaceTools: true });
      await MCPUtil.getFunctionTools(s, { namespaceTools: true });
    });
    expect(warnings).toHaveLength(1);
  });

  it("test_warning_names_the_prefix_the_tools_actually_got", async () => {
    const s = server(true);
    let prefix = "";
    const warnings = await utilWarnings(async () => {
      const tools = await MCPUtil.getFunctionTools(s, { namespaceTools: true });
      const name = tools[0]?.function.name ?? "";
      prefix = name.slice(0, name.lastIndexOf("__"));
    });
    expect(prefix).not.toBe("");
    expect(warnings.some((m) => m.includes(prefix))).toBe(true);
  });

  it("test_warns_via_get_all_function_tools", async () => {
    const s = server(true);
    const warnings = await utilWarnings(() =>
      MCPUtil.getAllFunctionTools([s], { namespaceTools: true }),
    );
    expect(warnings.some((m) => m.includes("name="))).toBe(true);
  });

  it("test_no_warning_via_get_all_function_tools_when_namespacing_off", async () => {
    const s = server(true);
    expect(
      await utilWarnings(() => MCPUtil.getAllFunctionTools([s], { namespaceTools: false })),
    ).toEqual([]);
  });

  it("test_warns_when_the_executor_builds_a_namespaced_registry", async () => {
    const executor = registry(server(true), true);
    const warnings = await utilWarnings(() => executor.initialize());
    expect(warnings.some((m) => m.includes("name="))).toBe(true);
  });
});

describe("TestDerivedNameWarningWhenPinning", () => {
  const server = (pinPath: string | null) =>
    fakeServer(DERIVED, [], {
      nameIsDerived: true,
      listTools: vi.fn(async () => [fakeTool]),
      trustConfig: new ToolTrustConfig({ pinPath }),
      connect: vi.fn(async () => {}),
    });

  it("test_warns_when_pinned_even_without_namespacing", async () => {
    const s = server(tmpPins());
    const warnings = await utilWarnings(() =>
      MCPUtil.getFunctionTools(s, { namespaceTools: false }),
    );
    expect(warnings.some((m) => m.includes("name="))).toBe(true);
  });

  it("test_the_pin_warning_names_the_consequence_for_approvals", async () => {
    const s = server(tmpPins());
    const warnings = await utilWarnings(() =>
      MCPUtil.getFunctionTools(s, { namespaceTools: false }),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.toLowerCase()).toContain("approv");
    expect(warnings[0]).not.toContain("64-character");
  });

  it("test_still_silent_when_neither_namespaced_nor_pinned", async () => {
    const s = server(null);
    expect(
      await utilWarnings(() => MCPUtil.getFunctionTools(s, { namespaceTools: false })),
    ).toEqual([]);
  });

  it("test_namespaced_and_pinned_reports_both_consequences", async () => {
    const s = server(tmpPins());
    const warnings = await utilWarnings(() =>
      MCPUtil.getFunctionTools(s, { namespaceTools: true }),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.toLowerCase()).toContain("approv");
    expect(warnings[0]).toContain("64-character");
  });

  it("test_executor_warns_for_a_pinned_server_without_namespacing", async () => {
    const executor = registry(server(tmpPins()), false);
    const warnings = await utilWarnings(() => executor.initialize());
    expect(warnings.some((m) => m.includes("name="))).toBe(true);
  });
});
