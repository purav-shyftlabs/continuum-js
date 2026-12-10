// Ported from tests/unit/tools/test_mcp_util.py @ continuum 2.1.0 (fa2f7de)
// TestBuildNamespacedToolName; the other classes are in mcp-util-tools.test.ts, mcp-util-derived-name.test.ts and mcp-util-derived-warning.test.ts.
import { describe, expect, it } from "vitest";
import { buildNamespacedToolName } from "../../src/index.js";

const PROVIDER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

describe("TestBuildNamespacedToolName", () => {
  it.each([
    "stdio: npx",
    "sse: https://api.example.com/mcp",
    "streamable_http: https://mcp.internal.corp:8443/v1/mcp",
    "sse: https://mcp-gateway.prod.us-east-1.internal.example-corp.com/v2/mcp",
    "weather",
  ])("test_auto_derived_server_names_produce_valid_keys[%s]", (serverName) => {
    // Auto-derived names carry ': ', '/', '.' and ':' -- all provider-invalid.
    const key = buildNamespacedToolName(serverName, "read_file");
    expect(key).toMatch(PROVIDER_NAME_RE);
  });

  it("test_long_server_name_is_truncated_within_budget", () => {
    const server = "sse: https://mcp-gateway.prod.us-east-1.internal.example-corp.com/v2/mcp";
    const key = buildNamespacedToolName(server, "list_directory_contents");
    expect(key.length).toBeLessThanOrEqual(64);
    expect(key).toMatch(PROVIDER_NAME_RE);
  });

  it("test_tool_name_survives_truncation_intact", () => {
    const server = "sse: https://mcp-gateway.prod.us-east-1.internal.example-corp.com/v2/mcp";
    const key = buildNamespacedToolName(server, "list_directory_contents");
    expect(key.endsWith("__list_directory_contents")).toBe(true);
  });

  it("test_truncated_prefixes_stay_distinct", () => {
    const a = "sse: https://mcp-gateway.prod.us-east-1.internal.example-corp.com/v2/mcp";
    const b = "sse: https://mcp-gateway.prod.us-east-1.internal.example-corp.com/v3/mcp";
    const tool = "list_directory_contents";
    expect(buildNamespacedToolName(a, tool)).not.toBe(buildNamespacedToolName(b, tool));
  });

  it("test_is_deterministic", () => {
    const server = "sse: https://api.example.com/mcp";
    expect(buildNamespacedToolName(server, "read_file")).toBe(
      buildNamespacedToolName(server, "read_file"),
    );
  });

  it("test_clean_server_name_is_untouched", () => {
    expect(buildNamespacedToolName("weather", "read_file")).toBe("weather__read_file");
  });
});
