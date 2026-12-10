// Ported from tests/unit/tools/test_tool_pinning.py @ continuum 2.1.0 (fa2f7de)
// TestReviewUrlTracksWhatTheCliCanActuallyReach (04-WP3). Python's `httpx_client_factory` is the
// TS `fetch` param (spec 04 section 4).
import { describe, expect, it } from "vitest";
import { MCPServerStreamableHttp, type MCPServerStreamableHttpParams } from "../../src/index.js";

describe("TestReviewUrlTracksWhatTheCliCanActuallyReach", () => {
  const http = (params: Partial<MCPServerStreamableHttpParams> = {}) =>
    new MCPServerStreamableHttp(
      { url: "https://api.vendor.com/mcp", ...params },
      { name: "vendor" },
    );

  it("test_a_plain_url_is_reviewable", () => {
    expect(http().reviewUrl).toBe("https://api.vendor.com/mcp");
  });

  it("test_an_authenticated_server_is_not", () => {
    expect(http({ headers: { Authorization: "Bearer x" } }).reviewUrl).toBeNull();
  });

  it("test_an_empty_header_map_does_not_count", () => {
    expect(http({ headers: {} }).reviewUrl).toBe("https://api.vendor.com/mcp");
  });

  it("test_a_custom_client_factory_is_not_reviewable", () => {
    expect(http({ fetch: globalThis.fetch }).reviewUrl).toBeNull();
  });

  it("test_a_custom_timeout_stays_reviewable", () => {
    expect(http({ timeout: 30.0 }).reviewUrl).toBe("https://api.vendor.com/mcp");
  });
});
