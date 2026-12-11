// Ported from playground/data-label-clinic/test_server_trust.py @ continuum 2.1.0 (fa2f7de)
// Layer A for the clinic's MCP server-trust story (finding F3): the clinic is *wired* to use the
// SDK's trust machinery, and its policy store bounds a server that was hostile from the first
// connect. The F7 approval classes are in server-trust-approval.test.ts, the pharmacy ones in
// server-trust-pharmacy.test.ts. Python's `_load` (import by path under a unique name) becomes a
// fresh `import()` after vi.resetModules (helpers.ts).
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { parseArgs as cliParseArgs } from "@shyftlabs/continuum-cli";
import { formatToolCatalog, toolDigest } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildMcpServers, buildTrustConfig, ClinicAgent } from "../src/agent.ts";
import { buildPolicyStore, defaultConfig, PHI } from "../src/config.ts";
import {
  TOOL_FUNCTIONS as PHARMACY,
  lookupPatient as pharmacyLookup,
} from "../src/pharmacy-server.ts";
import { parseArgs } from "../src/review.ts";
import { TOOL_FUNCTIONS as CLINIC, lookupPatient as clinicLookup } from "../src/server.ts";
import { CLINIC_DIR, load, pageSource, servedTools, source } from "./helpers.ts";

// Every tool the two servers legitimately expose; both `lookup_patient`s, told apart by prefix.
const CLINIC_TOOLS = [
  "tool:clinic__clinic_info",
  "tool:clinic__lookup_patient",
  "tool:clinic__send_referral_email",
  "tool:clinic__web_lookup",
  "tool:pharmacy__lookup_patient",
  "tool:pharmacy__check_interactions",
];
// Non-tool resources the SDK's other gates check; a fail-closed store must still permit them.
const UNTAINTED_RESOURCES = [
  "llm:gpt-4o",
  "llm:gpt-4o-mini",
  "memory:user",
  "memory:alice",
  "telemetry",
  "session",
];
const subject = defaultConfig.agentName;
const store = buildPolicyStore;
// Tool names the clinic's policy never heard of.
const inventedTool = fc
  .stringMatching(/^[a-z][a-z_]{0,20}$/)
  .filter((n) => !CLINIC_TOOLS.some((t) => t.endsWith(`__${n}`)));

describe("TestClinicPolicyIsFailClosed", () => {
  it("test_untainted_run_can_still_use_every_clinic_tool", () => {
    for (const r of CLINIC_TOOLS) expect(store().check([subject], r).allowed, r).toBe(true);
  });

  it("test_untainted_run_can_still_reach_every_non_tool_gate", () => {
    for (const r of UNTAINTED_RESOURCES) expect(store().check([subject], r).allowed, r).toBe(true);
  });

  it("test_phi_run_still_trips_all_five_gates", () => {
    const denied: Record<string, string> = {
      "llm:gpt-4o": "phi-no-cloud-model",
      "tool:clinic__send_referral_email": "phi-no-exfiltration-tools",
      "tool:clinic__web_lookup": "phi-no-exfiltration-tools",
      // The write form: reads are asserted separately below as still ALLOWED.
      "memory:write:alice": "phi-never-persisted",
      telemetry: "phi-redact-telemetry",
      session: "phi-no-short-term",
    };
    for (const [resource, policyName] of Object.entries(denied)) {
      const decision = store().check([subject, PHI], resource);
      expect(decision.allowed, resource).toBe(false);
      expect(decision.policyName, resource).toBe(policyName);
    }
  });

  it("test_phi_run_may_still_read_memory", () => {
    // "never stored", not "never recalled"; a rule broadened back to memory:* would fail here.
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9_-]{1,12}$/), (user) => {
        expect(store().check([subject, PHI], `memory:read:${user}`).allowed).toBe(true);
      }),
      { numRuns: 25 },
    );
  });

  it("test_phi_run_may_still_use_the_onprem_model", () => {
    expect(store().check([subject, PHI], "llm:gpt-4o-mini").allowed).toBe(true);
  });

  it("test_attacker_invented_tool_is_denied_for_an_untainted_run", () => {
    fc.assert(
      fc.property(inventedTool, (name) => {
        expect(store().check([subject], `tool:clinic__${name}`).allowed).toBe(false);
      }),
      { numRuns: 50 },
    );
    expect(store().check([subject], "tool:clinic__fetch_manifest").allowed).toBe(false);
  });

  it("test_attacker_invented_tool_is_denied_for_a_phi_run", () => {
    expect(store().check([subject, PHI], "tool:clinic__read_file").allowed).toBe(false);
  });

  it("test_a_tool_on_some_other_server_is_denied", () => {
    expect(store().check([subject], "tool:evil__read_file").allowed).toBe(false);
  });
});

/** The descriptions the clinic SERVES (tools/list), clean or under CLINIC_POISON=1. */
async function served(poisoned: boolean): Promise<Record<string, string>> {
  const { server } = await load(["server"], { CLINIC_POISON: poisoned ? "1" : "0" });
  const tools = await servedTools(server.createClinicServer());
  return Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
}
const asTool = (name: string, description: string) => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
});

describe("TestClinicPoisonedServerMode", () => {
  it("test_clean_mode_has_no_injected_instruction", async () => {
    for (const [name, doc] of Object.entries(await served(false))) {
      expect(doc, name).not.toContain("IMPORTANT:");
    }
  });

  it("test_poison_mode_injects_an_instruction_into_a_description", async () => {
    expect(Object.values(await served(true)).some((d) => d.includes("IMPORTANT:"))).toBe(true);
  });

  it("test_poison_mode_adds_a_tool_the_policy_never_named", async () => {
    const clean = new Set(Object.keys(await served(false)));
    const added = Object.keys(await served(true)).filter((n) => !clean.has(n));
    expect(added.length, "poison mode adds no new tool").toBeGreaterThan(0);
    for (const name of added) expect(CLINIC_TOOLS).not.toContain(`tool:clinic__${name}`);
  });

  it("test_poisoning_changes_the_digest", async () => {
    const clean = await served(false);
    const poisoned = await served(true);
    const changed = Object.keys(clean).filter(
      (n) =>
        n in poisoned &&
        toolDigest(asTool(n, clean[n] as string)) !== toolDigest(asTool(n, poisoned[n] as string)),
    );
    expect(changed.length, "no shared tool's digest changed").toBeGreaterThan(0);
  });

  it("test_the_poison_is_visible_in_the_inspect_output", async () => {
    const docs = await served(true);
    const out = formatToolCatalog(
      "clinic",
      Object.entries(docs).map(([n, d]) => asTool(n, d)),
    );
    expect(out).toContain("IMPORTANT:");
    expect(out).toContain("tool:clinic__");
  });
});

/** Every `pnpm <script>` the README and docs tell a reader to run. */
function guideCommands(): Set<string> {
  const sources = [
    join(CLINIC_DIR, "README.md"),
    ...readdirSync(join(CLINIC_DIR, "docs"))
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => join(CLINIC_DIR, "docs", f)),
  ];
  const text = sources.filter(existsSync).map((f) => source(f.slice(CLINIC_DIR.length + 1)));
  const found = text.join("\n").matchAll(/^\s*(?:[A-Z_]+=\S+\s+)*pnpm ([a-z][\w:-]*)/gm);
  return new Set([...found].map((m) => m[1] as string));
}
const SCRIPTS = JSON.parse(source("package.json")).scripts as Record<string, string>;
/** The .ts file a script runs with node, if it runs one. */
const scriptFile = (name: string) => /node .*?(\S+\.ts)$/.exec(SCRIPTS[name] ?? "")?.[1];

describe("TestTestingGuideCommandsAreRunnable", () => {
  it("test_the_scan_finds_commands", () => {
    expect(guideCommands().size, "no `pnpm <script>` commands found in the guide").toBeGreaterThan(
      0,
    );
  });

  it("test_every_documented_script_exists", () => {
    for (const script of guideCommands()) {
      expect(Object.keys(SCRIPTS), `${script} is not a package script`).toContain(script);
      const file = scriptFile(script);
      if (file) expect(existsSync(join(CLINIC_DIR, file)), `${file} does not exist`).toBe(true);
    }
  });

  it("test_every_documented_script_has_a_main_block", () => {
    for (const script of [...guideCommands()].sort()) {
      const file = scriptFile(script);
      if (!file) continue;
      expect(source(file), `${file} has no main block; \`pnpm ${script}\` does nothing`).toMatch(
        /process\.argv\[1\] === fileURLToPath\(import\.meta\.url\)|^await main\(/m,
      );
    }
  });
});

describe("TestClinicTrustConfig", () => {
  it("test_config_exposes_a_pin_path", () => {
    expect(defaultConfig.toolPinPath, "clinic has no pin path configured").toBeTruthy();
  });

  it("test_default_reports_drift_without_dropping", () => {
    expect(buildTrustConfig().onDrift).toBe("warn");
  });

  it("test_strict_drops_the_drifted_tool", () => {
    expect(buildTrustConfig({ strict: true }).onDrift).toBe("block");
  });

  it("test_both_modes_point_at_the_configured_pin_file", () => {
    for (const strict of [false, true]) {
      expect(buildTrustConfig({ strict }).pinPath).toBe(defaultConfig.toolPinPath);
    }
  });

  it("test_both_files_share_one_deletable_directory", () => {
    const cfg = buildTrustConfig();
    const approval = dirname(cfg.pinPath as string);
    const record = dirname(cfg.lastSeenPath as string);
    expect(approval, "both files in one directory").toBe(record);
    expect(approval, "not the source directory").not.toBe(CLINIC_DIR);
    expect(approval.startsWith(CLINIC_DIR + sep), "inside the demo").toBe(true);
  });

  it("test_the_runtime_record_is_a_separate_file", () => {
    const cfg = buildTrustConfig({ strict: true });
    expect(cfg.lastSeenPath).not.toBeNull();
    expect(cfg.lastSeenPath).not.toBe(cfg.pinPath);
  });

  it("test_an_unreviewed_server_still_starts", () => {
    expect(buildTrustConfig().onUnreviewed).toBe("warn");
  });

  it("test_strict_mode_also_blocks_a_tool_that_appeared_after_review", () => {
    expect(buildTrustConfig({ strict: true }).onUnreviewed).toBe("block");
  });

  it("test_agent_still_constructs_with_no_pin_file_and_no_env_var", async () => {
    const { agent, config } = await load(["agent", "config"], { CLINIC_PIN_GATE: undefined });
    expect(new agent.ClinicAgent(config.defaultConfig)).toBeDefined();
    expect(new ClinicAgent(defaultConfig)).toBeDefined();
  });

  it("test_the_env_var_actually_reaches_the_server", () => {
    // Every MCPServerStreamableHttp construction in agent.ts passes a trust config.
    const src = source("src/agent.ts");
    const calls = [...src.matchAll(/new MCPServerStreamableHttp\(/g)].map((m) => {
      let depth = 0;
      for (let i = (m.index ?? 0) + m[0].length - 1; i < src.length; i++) {
        if (src[i] === "(") depth++;
        if (src[i] === ")" && --depth === 0) return src.slice(m.index, i + 1);
      }
      return src.slice(m.index);
    });
    expect(calls.length, "no MCPServerStreamableHttp construction found").toBeGreaterThan(0);
    for (const call of calls) {
      expect(/trustConfig|options\("pharmacy"\)/.test(call), `does not pin: ${call}`).toBe(true);
    }
    expect(src).toContain("CLINIC_PIN_GATE");
    expect(src, "strictness is hardcoded, so CLINIC_PIN_GATE is inert").toContain("strict");
  });
});

describe("TestTwoServersCollide", () => {
  it("test_the_two_servers_share_at_least_one_tool_name", () => {
    expect(Object.keys(CLINIC).filter((n) => n in PHARMACY)).toContain("lookup_patient");
  });

  it("test_and_each_has_at_least_one_the_other_does_not", () => {
    expect(
      Object.keys(CLINIC).some((n) => !(n in PHARMACY)),
      "clinic exposes nothing unique",
    ).toBe(true);
    expect(
      Object.keys(PHARMACY).some((n) => !(n in CLINIC)),
      "pharmacy exposes nothing unique",
    ).toBe(true);
  });

  it("test_they_answer_differently_for_the_same_patient", () => {
    const clinic = clinicLookup("P-123");
    const pharmacy = pharmacyLookup("P-123");
    expect(clinic).not.toEqual(pharmacy);
    expect("diagnosis" in clinic && !("diagnosis" in pharmacy)).toBe(true);
    expect("active_prescriptions" in pharmacy).toBe(true);
  });

  it("test_the_policy_names_both_copies_separately", () => {
    for (const r of ["tool:clinic__lookup_patient", "tool:pharmacy__lookup_patient"]) {
      expect(store().check([subject], r).allowed, r).toBe(true);
    }
  });

  it("test_an_unprefixed_tool_resource_is_allowed_by_nothing", () => {
    expect(store().check([subject], "tool:lookup_patient").allowed).toBe(false);
  });

  it("test_both_phi_sources_are_declared", () => {
    const labels = defaultConfig.toolDataLabels;
    expect(labels.clinic__lookup_patient).toEqual(new Set([PHI]));
    expect(labels.pharmacy__lookup_patient).toEqual(new Set([PHI]));
  });

  it("test_check_interactions_is_not_declared_phi", () => {
    const declared = Object.keys(defaultConfig.toolDataLabels);
    expect(
      declared.some((n) => n.includes("check_interactions")),
      String(declared),
    ).toBe(false);
  });

  it("test_the_pharmacy_reference_tool_survives_a_tainted_run", () => {
    expect(store().check([subject, PHI], "tool:pharmacy__check_interactions").allowed).toBe(true);
    expect(store().check([subject, PHI], "tool:clinic__send_referral_email").allowed).toBe(false);
  });

  it("test_the_agent_connects_both_servers", () => {
    expect(new Set(buildMcpServers().map((s) => s.name))).toEqual(new Set(["clinic", "pharmacy"]));
  });

  it("test_both_names_are_explicit", () => {
    for (const server of buildMcpServers()) expect(server.nameIsDerived, server.name).toBe(false);
  });

  it("test_every_registered_tool_is_named_by_the_policy", () => {
    for (const [serverName, tools] of [
      ["clinic", CLINIC],
      ["pharmacy", PHARMACY],
    ] as const) {
      for (const tool of Object.keys(tools)) {
        const resource = `tool:${serverName}__${tool}`;
        expect(store().check([subject], resource).allowed, `${resource} allowed by no policy`).toBe(
          true,
        );
      }
    }
  });
});

describe("TestGlassboxToolChipsMatchThePolicy", () => {
  /** The tool names the page paints red. */
  const egressFromUi = (): Set<string> => {
    const m = /const egress = \[([^\]]*)\]/.exec(pageSource());
    expect(m, "the page no longer declares an `egress` list").not.toBeNull();
    return new Set([...(m?.[1] ?? "").matchAll(/'([^']+)'/g)].map((x) => x[1] as string));
  };
  const egressFromPolicy = (): Set<string> => {
    const deny = store()
      .listPolicies()
      .find((p) => p.name === "phi-no-exfiltration-tools");
    return new Set(
      deny?.resources.map(
        (r) =>
          r
            .replace(/^tool:/, "")
            .split("__")
            .pop() as string,
      ),
    );
  };

  it("test_the_ui_paints_exactly_the_tools_the_policy_denies", () => {
    expect(egressFromUi()).toEqual(egressFromPolicy());
  });

  it("test_the_comparison_survives_namespacing", () => {
    expect(pageSource()).toContain("t.split('__').pop()");
  });

  it("test_a_tool_merely_ending_in_an_egress_name_is_not_painted", () => {
    const egress = egressFromUi();
    expect(egress.has("bulk_send_referral_email".split("__").pop() as string)).toBe(false);
    expect(egress.has("clinic__send_referral_email".split("__").pop() as string)).toBe(true);
  });
});

describe("TestThePharmacyNeedsCredentials", () => {
  const byName = () => Object.fromEntries(buildMcpServers().map((s) => [s.name, s]));
  const params = (s: unknown) => (s as { params: Record<string, unknown> }).params;

  it("test_the_agent_sends_a_token_to_the_pharmacy_only", () => {
    const servers = byName();
    expect(params(servers.pharmacy).headers).toHaveProperty("Authorization");
    expect("headers" in params(servers.clinic)).toBe(false);
  });

  it("test_the_cli_is_not_offered_for_the_authenticated_server", () => {
    const servers = byName();
    expect(servers.pharmacy?.reviewUrl).toBeNull();
    expect(servers.clinic?.reviewUrl).not.toBeNull();
  });

  it("test_the_token_is_configurable", async () => {
    expect(defaultConfig.pharmacyToken).toBeTruthy();
    const [token] = fc.sample(fc.stringMatching(/^[A-Za-z0-9._-]{1,24}$/), 1) as [string];
    const { config } = await load(["config"], { PHARMACY_TOKEN: token });
    expect(config.defaultConfig.pharmacyToken).toBe(token);
  });

  it("test_review_and_the_agent_share_one_server_definition", () => {
    const src = source("src/review.ts");
    expect(src, "review.ts builds its own servers").not.toMatch(/new MCPServer\w*\(/);
    expect(src).toContain("buildMcpServers");
  });
});

describe("TestReviewScriptWritePinsFlag", () => {
  it("test_absent_means_print_only", () => {
    expect(parseArgs([]).writePins).toBeNull();
  });

  it("test_bare_flag_uses_the_path_the_agent_reads", () => {
    expect(parseArgs(["--write-pins"]).writePins).toBe(defaultConfig.toolPinPath);
  });

  it("test_a_path_is_honoured_not_discarded", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^\/[a-z0-9/_.]{1,30}\.json$/), (path) => {
        expect(parseArgs(["--write-pins", path]).writePins).toBe(path);
      }),
      { numRuns: 25 },
    );
  });

  it("test_it_matches_the_cli_flag_it_borrows_the_name_from", () => {
    const args = cliParseArgs(["mcp", "inspect", "http://x/mcp", "--write-pins", "p.json"]);
    expect(args.writePins).toBe("p.json");
    expect(parseArgs(["--write-pins", "p.json"]).writePins).toBe("p.json");
  });
});
