// Ported from tests/unit/test_log_identity.py @ continuum 2.1.0 (fa2f7de)
// The MemoryClient.search case only (the rest is in packages/core and packages/observability): the
// search line names the user by the same pseudonym every other line uses. Ids and secrets are generated.
import { logId } from "@shyftlabs/continuum-core";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryClient, MemoryConfig, MemorySearchResult } from "../../src/index.js";
import { asProvider, mockProvider } from "./client-helpers.js";

const secret = fc.stringMatching(/^[0-9a-f]{32,64}$/);
const user = fc
  .tuple(fc.stringMatching(/^[a-z]{3,10}$/), fc.stringMatching(/^[a-z0-9-]{1,10}$/))
  .map(([name, conv]) => `c:${conv}:u:${name}@clinic.example`);

describe("TestOneIdOnePseudonym", () => {
  it("test_the_memory_search_line_names_the_same_user_as_the_result_line", async () => {
    await fc.assert(
      fc.asyncProperty(secret, user, async (s, alice) => {
        overrideSettings({ logPromptContent: false, sessionIdSecret: s });
        const logs = captureLogs({ logger: "continuum.memory.client" });
        const provider = mockProvider({
          searchResult: new MemorySearchResult({
            results: [],
            query: "",
            limit: 5,
            totalResults: 0,
          }),
        });
        const client = new MemoryClient({
          config: new MemoryConfig({ enabled: true, memory_isolation: "user" }),
          provider: asProvider(provider),
        });
        await client.search("what did I say?", { userId: alice });
        const lines = logs.records
          .map((r) => r.getMessage())
          .filter((m) => m.includes("MEMORY CLIENT SEARCH:"));
        expect(lines.length).toBeGreaterThan(0); // the search line was emitted
        expect(lines.at(-1)).toContain(String(logId(alice)));
        expect(lines.at(-1)).not.toContain(alice);
      }),
      { numRuns: 15 },
    );
  });
});
