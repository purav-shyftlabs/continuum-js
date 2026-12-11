// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
import {
  assertClean,
  CANARY,
  captureLogs,
  mockFetch,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import { describe, it } from "vitest";
import { HeadroomClient } from "../../src/index.js";

function client(response: Record<string, unknown>): HeadroomClient {
  return new HeadroomClient({
    apiBase: "http://sidecar.test",
    fetch: mockFetch(() => Response.json(response)),
  });
}

describe("TestHeadroomSidecar", () => {
  it("test_the_request", async () => {
    overrideSettings({ logPromptContent: false });
    const logged = captureLogs();
    await client({ messages: [], tokens_before: 10, tokens_after: 5 }).compress(
      [{ role: "user", content: CANARY }],
      "gpt-4o-mini",
    );
    assertClean(logged.text(), "headroom.client.compress(request)");
  });

  it("test_the_response", async () => {
    overrideSettings({ logPromptContent: false });
    const logged = captureLogs();
    await client({
      messages: [{ role: "user", content: CANARY }],
      tokens_before: 10,
      tokens_after: 5,
    }).compress([{ role: "user", content: "x" }], "gpt-4o-mini");
    assertClean(logged.text(), "headroom.client.compress(response)");
  });
});
