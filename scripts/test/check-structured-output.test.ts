// TS-only: check-structured-output.ts: setupEnv must drop stale gateway exports before the settings the SDK
// reads see them (ESM hoists the @shyftlabs/continuum-* imports above setupEnv, Python runs it first).
import { resetSettings, settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { setupEnv } from "../check-structured-output.ts";

// No .env on disk: every gateway var in the shell is a stale export.
vi.mock("../_lib/load-env.ts", async (orig) => ({
  ...(await orig<object>()),
  loadEnv: () => ({}),
}));

describe("setupEnv", () => {
  it("re-reads settings after dropping stale gateway exports", () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    fc.assert(
      fc.property(fc.webUrl(), fc.string({ minLength: 1 }), (url, key) => {
        vi.stubEnv("SMART_GATEWAY_URL", url);
        vi.stubEnv("SMART_GATEWAY_API_KEY", key);
        resetSettings(); // the snapshot the hoisted imports took, stale vars included
        expect(settings.smartGatewayUrl).toBe(url);
        setupEnv();
        expect(settings.smartGatewayUrl).toBeFalsy();
        expect(settings.smartGatewayApiKey).toBeFalsy();
      }),
      { numRuns: 25 },
    );
  });
});
