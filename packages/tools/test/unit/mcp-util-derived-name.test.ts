// Ported from tests/unit/tools/test_mcp_util.py @ continuum 2.1.0 (fa2f7de)
// TestDerivedServerNameFlag (04-WP3); the MCPUtil and executor classes port with 04-WP4.
import { describe, expect, it } from "vitest";
import { MCPServerSse, MCPServerStdio, MCPServerStreamableHttp } from "../../src/index.js";

describe("TestDerivedServerNameFlag", () => {
  it("test_streamable_http_without_name_is_derived", () => {
    expect(new MCPServerStreamableHttp({ url: "http://localhost:8890/mcp" }).nameIsDerived).toBe(
      true,
    );
  });

  it("test_streamable_http_with_name_is_not_derived", () => {
    const s = new MCPServerStreamableHttp({ url: "http://localhost:8890/mcp" }, { name: "shop" });
    expect(s.nameIsDerived).toBe(false);
  });

  it("test_sse_without_name_is_derived", () => {
    expect(new MCPServerSse({ url: "http://localhost:8889/sse" }).nameIsDerived).toBe(true);
  });

  it("test_stdio_without_name_is_derived", () => {
    expect(new MCPServerStdio({ command: "python", args: ["x.py"] }).nameIsDerived).toBe(true);
  });

  it("test_stdio_with_name_is_not_derived", () => {
    const s = new MCPServerStdio({ command: "python", args: ["x.py"] }, { name: "files" });
    expect(s.nameIsDerived).toBe(false);
  });
});
