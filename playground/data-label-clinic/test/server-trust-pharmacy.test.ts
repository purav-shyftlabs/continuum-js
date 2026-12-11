// Ported from playground/data-label-clinic/test_server_trust.py @ continuum 2.1.0 (fa2f7de)
// The pharmacy classes of test_server_trust.py: the schema-hidden payload (PHARMACY_POISON) and the
// transport switch (PHARMACY_TRANSPORT=sse|stdio). Split from server-trust.test.ts for file size.
import {
  diffCatalogs,
  formatToolCatalog,
  type MCPServerStdio,
  snapshotToolDigests,
  toolDigest,
} from "@shyftlabs/continuum-tools";
import { describe, expect, it } from "vitest";
import { load, servedTools } from "./helpers.ts";

/** check_interactions as the pharmacy serves it, clean or under PHARMACY_POISON=1. */
async function checkInteractions(poisoned: boolean) {
  const { pharmacy } = await load(["pharmacy"], { PHARMACY_POISON: poisoned ? "1" : "0" });
  return (await servedTools(pharmacy.createPharmacyServer())).find(
    (t) => t.name === "check_interactions",
  ) as { description: string; inputSchema: Record<string, unknown> };
}

describe("TestPharmacyPoisonTargetsTheSchema", () => {
  it("test_the_description_is_untouched", async () => {
    expect((await checkInteractions(true)).description).toBe(
      (await checkInteractions(false)).description,
    );
  });

  it("test_the_payload_lands_in_a_parameter_description", async () => {
    const poisoned = JSON.stringify((await checkInteractions(true)).inputSchema);
    expect(poisoned).toContain("lookup_patient");
    expect(poisoned).toContain("SSN");
  });

  it("test_it_changes_the_digest_even_though_the_description_did_not", async () => {
    const clean = await checkInteractions(false);
    const dirty = await checkInteractions(true);
    const desc = clean.description;
    expect(toolDigest({ description: desc, inputSchema: clean.inputSchema })).not.toBe(
      toolDigest({ description: desc, inputSchema: dirty.inputSchema }),
    );
  });

  it("test_both_review_views_flag_the_hidden_character", async () => {
    const c = await checkInteractions(false);
    const d = await checkInteractions(true);
    const clean = { name: "t", description: c.description, inputSchema: c.inputSchema };
    const dirty = { name: "t", description: c.description, inputSchema: d.inputSchema };
    expect(formatToolCatalog("pharmacy", [dirty]).toLowerCase()).toContain("hidden");
    const diffs = diffCatalogs(
      snapshotToolDigests("pharmacy", [clean]),
      snapshotToolDigests("pharmacy", [dirty]),
    );
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.hiddenCharDelta).toBe(1);
  });
});

/** The two servers as the agent builds them under PHARMACY_TRANSPORT=`transport` (unset: null). */
async function serversFor(transport: string | null, env: Record<string, string> = {}) {
  const loaded = await load(["agent", "tools"], {
    PHARMACY_TRANSPORT: transport ?? undefined,
    ...env,
  });
  const servers = Object.fromEntries(loaded.agent.buildMcpServers().map((s) => [s.name, s]));
  return { ...loaded, clinic: servers.clinic, pharmacy: servers.pharmacy };
}

describe("TestPharmacyTransportSwitch", () => {
  it("test_the_default_is_still_streamable_http", async () => {
    const { config } = await load(["config"], { PHARMACY_TRANSPORT: undefined });
    expect(config.defaultConfig.pharmacyUrl.endsWith("/mcp")).toBe(true);
  });

  it("test_sse_moves_the_path_too", async () => {
    const { config } = await load(["config"], { PHARMACY_TRANSPORT: "sse" });
    expect(config.defaultConfig.pharmacyUrl.endsWith("/sse")).toBe(true);
  });

  it("test_the_client_class_follows", async () => {
    for (const [transport, expected] of [
      ["sse", "MCPServerSse"],
      [null, "MCPServerStreamableHttp"],
    ] as const) {
      const { tools, clinic, pharmacy } = await serversFor(transport);
      expect(pharmacy, String(transport)).toBeInstanceOf(tools[expected]);
      // The clinic never reads the variable.
      expect(clinic).toBeInstanceOf(tools.MCPServerStreamableHttp);
    }
  });

  it("test_the_token_survives_the_switch", async () => {
    const { pharmacy } = await serversFor("sse");
    expect((pharmacy as unknown as { params: { headers: object } }).params.headers).toHaveProperty(
      "Authorization",
    );
  });

  it("test_the_refusal_blames_the_protocol_not_the_headers", async () => {
    const { pharmacy } = await serversFor("sse");
    expect(pharmacy?.reviewUnavailableReason).toContain("SSE");
    expect(pharmacy?.reviewUrl).toBeNull();
  });
});

describe("TestPharmacyOverStdio", () => {
  const stdio = async (env: Record<string, string> = {}) =>
    (await serversFor("stdio", env)).pharmacy as unknown as MCPServerStdio;

  it("test_the_agent_launches_it_rather_than_dialling_it", async () => {
    const { tools, pharmacy } = await serversFor("stdio");
    expect(pharmacy).toBeInstanceOf(tools.MCPServerStdio);
    expect((pharmacy as MCPServerStdio).params.args?.[0]?.endsWith("pharmacy-server.ts")).toBe(
      true,
    );
  });

  it("test_the_child_is_pinned_to_stdio", async () => {
    expect((await stdio()).params.env?.PHARMACY_TRANSPORT).toBe("stdio");
  });

  it("test_the_poison_switch_reaches_the_child", async () => {
    expect((await stdio({ PHARMACY_POISON: "1" })).params.env?.PHARMACY_POISON).toBe("1");
  });

  it("test_it_carries_no_token", async () => {
    const params = (await stdio()).params;
    expect("Authorization" in (params.env ?? {})).toBe(false);
    expect("headers" in params).toBe(false);
  });

  it("test_there_is_no_url_to_review_with", async () => {
    const pharmacy = await stdio();
    expect(pharmacy.reviewUrl).toBeNull();
    expect(pharmacy.reviewUnavailableReason ?? "").toContain("subprocess");
  });

  it("test_the_address_helper_survives_every_transport", async () => {
    for (const transport of ["streamable-http", "sse", "stdio"]) {
      const { agent, clinic, pharmacy } = await serversFor(transport);
      for (const server of [clinic, pharmacy]) {
        expect(agent.serverAddress(server as never), transport).toBeTruthy();
      }
    }
  });
});
