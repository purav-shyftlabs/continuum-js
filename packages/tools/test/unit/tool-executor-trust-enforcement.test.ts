// Ported from tests/unit/tools/test_tool_trust_enforcement.py @ continuum 2.1.0 (fa2f7de)
// The ToolExecutor classes (04-WP4); the session-server classes are in
// tool-trust-enforcement-session.test.ts. The read step names the TS API (`reviewServer`).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  loadPins,
  MCPConnectionError,
  type MCPServer,
  MCPServerStdio,
  MCPServerStreamableHttp,
  MCPServerUnreviewedError,
  type MCPTool,
  savePins,
  snapshotToolDigests,
  ToolExecutor,
  type ToolRegistry,
  ToolTrustConfig,
  type ToolTrustConfigInit,
} from "../../src/index.js";
import { rejection, serve, tool } from "./session-fakes.js";

const pinsPath = () => join(mkdtempSync(join(tmpdir(), "trust-exec-")), "tool-pins.json");

function named(name: string, trust: ToolTrustConfig, served: MCPTool[]) {
  const s = new MCPServerStreamableHttp(
    { url: "http://localhost:8888/mcp" },
    { cacheToolsList: false, name, trustConfig: trust },
  );
  serve(s, served);
  return s;
}

const registryOf = (...servers: MCPServer[]) => new Map(servers.map((s) => [s, null] as const));
const build = (servers: MCPServer[], target: ToolRegistry = new Map(), namespaceTools = true) =>
  new ToolExecutor({ toolRegistry: registryOf(...servers), namespaceTools })
    .buildRegistry(registryOf(...servers), target)
    .then(() => target);

describe("TestTrustGateRunsBeforeNamespacing", () => {
  it("test_raw_named_pins_satisfy_a_namespaced_registry", async () => {
    const pins = pinsPath();
    const tools = [tool("lookup_patient", "Look up a patient.")];
    savePins(pins, { clinic: snapshotToolDigests("clinic", tools) });
    const server = named("clinic", new ToolTrustConfig({ pinPath: pins }), tools);

    const registry = await build([server]);

    expect([...registry.keys()]).toEqual(["clinic__lookup_patient"]);
    expect(Object.keys(loadPins(pins).clinic ?? {})).toEqual(["lookup_patient"]);
  });

  it("test_pins_keyed_by_the_namespaced_name_do_not_satisfy_the_gate", async () => {
    const pins = pinsPath();
    const tools = [tool("lookup_patient", "Look up a patient.")];
    const entry = snapshotToolDigests("clinic", tools);
    savePins(pins, { clinic: { clinic__lookup_patient: entry.lookup_patient } } as never);
    const server = named("clinic", new ToolTrustConfig({ pinPath: pins }), tools);
    // Unreviewed under on_unreviewed="block".
    expect(await server.listTools().catch(() => [])).toEqual([]);
  });
});

describe("TestEveryUnreviewedServerIsNamedAtOnce", () => {
  const seeded = () => {
    const pins = pinsPath();
    savePins(pins, { unrelated: snapshotToolDigests("unrelated", [tool("z", "Z.")]) });
    return pins;
  };
  const unreviewed = (name: string, tools: MCPTool[], pins: string) =>
    named(name, new ToolTrustConfig({ pinPath: pins }), tools);
  const approved = (name: string, tools: MCPTool[], pins: string) => {
    savePins(pins, { ...loadPins(pins), [name]: snapshotToolDigests(name, tools) });
    return named(name, new ToolTrustConfig({ pinPath: pins }), tools);
  };
  const refusal = async (servers: MCPServer[]) => {
    const e = await rejection(build(servers));
    expect(e).toBeInstanceOf(MCPServerUnreviewedError);
    return e as MCPServerUnreviewedError;
  };

  it("test_one_error_names_every_unreviewed_server", async () => {
    const pins = seeded();
    const message = (
      await refusal([
        unreviewed("clinic", [tool("a", "A.")], pins),
        unreviewed("pharmacy", [tool("b", "B.")], pins),
      ])
    ).message;
    expect(message).toContain("clinic");
    expect(message).toContain("pharmacy");
  });

  it("test_each_server_gets_its_own_approve_command", async () => {
    const pins = seeded();
    const message = (
      await refusal([
        unreviewed("clinic", [tool("a", "A.")], pins),
        unreviewed("pharmacy", [tool("b", "B.")], pins),
      ])
    ).message;
    expect(message).toContain("continuum mcp approve clinic");
    expect(message).toContain("continuum mcp approve pharmacy");
  });

  it("test_a_server_the_cli_cannot_review_still_shows_how_to_read_it", async () => {
    const pins = seeded();
    const http = unreviewed("clinic", [tool("a", "A.")], pins);
    const local = new MCPServerStdio(
      { command: "python", args: ["srv.py"] },
      { cacheToolsList: false, name: "local", trustConfig: new ToolTrustConfig({ pinPath: pins }) },
    );
    serve(local, [tool("b", "B.")]);
    const message = (await refusal([http, local])).message;
    expect(message).toContain("continuum mcp inspect"); // the HTTP server keeps its CLI route
    expect(message).toContain("reviewServer"); // the stdio server must still say how to read it
  });

  it("test_server_name_still_carries_one_for_existing_handlers", async () => {
    const pins = seeded();
    const e = await refusal([
      unreviewed("clinic", [tool("a", "A.")], pins),
      unreviewed("pharmacy", [tool("b", "B.")], pins),
    ]);
    expect(e.context.server_name).toBe("clinic");
    expect(e.context.server_names).toEqual(["clinic", "pharmacy"]);
  });

  it("test_a_reviewed_server_is_not_named", async () => {
    const pins = pinsPath();
    const b = approved("pharmacy", [tool("b", "B.")], pins);
    const a = unreviewed("clinic", [tool("a", "A.")], pins);
    const message = (await refusal([a, b])).message;
    expect(message).toContain("clinic");
    expect(message).not.toContain("pharmacy");
  });

  it("test_a_single_unreviewed_server_is_reported_exactly_as_before", async () => {
    const pins = seeded();
    const tools = [tool("a", "A.")];
    const alone = await rejection(unreviewed("clinic", tools, pins).listTools());
    const viaRegistry = await refusal([unreviewed("clinic", tools, pins)]);
    expect(String(viaRegistry)).toBe(String(alone));
    expect(viaRegistry.message).toBe(alone.message);
  });

  it("test_a_connection_failure_is_not_folded_in", async () => {
    const pins = seeded();
    const a = unreviewed("clinic", [tool("a", "A.")], pins);
    const b = unreviewed("pharmacy", [tool("b", "B.")], pins);
    vi.spyOn(b, "listTools").mockRejectedValue(
      new MCPConnectionError("down", { serverName: "pharmacy" }),
    );
    expect(await rejection(build([a, b]))).toBeInstanceOf(MCPConnectionError);
  });

  it("test_warn_mode_still_registers_every_tool", async () => {
    const pins = seeded();
    const cfg: ToolTrustConfigInit = { pinPath: pins, onUnreviewed: "warn" };
    const a = named("clinic", new ToolTrustConfig(cfg), [tool("a", "A.")]);
    const b = named("pharmacy", new ToolTrustConfig(cfg), [tool("b", "B.")]);
    const registry = await build([a, b]);
    expect([...registry.keys()].sort()).toEqual(["clinic__a", "pharmacy__b"]);
  });
});

describe("TestTheReadStepIsActionable", () => {
  it("test_the_aggregated_refusal_shows_it_too", async () => {
    // The per-server block is what a multi-server refusal composes from, so the import has to be
    // in the block and not in surrounding prose.
    const pins = pinsPath();
    savePins(pins, { other: snapshotToolDigests("other", [tool("z", "Z.")]) });
    const a = named("clinic", new ToolTrustConfig({ pinPath: pins }), [tool("a", "A.")]);
    const b = new MCPServerStdio(
      { command: "python", args: ["s.py"] },
      {
        cacheToolsList: false,
        name: "local",
        trustConfig: new ToolTrustConfig({ pinPath: pins, onUnreviewed: "block" }),
      },
    );
    serve(b, [tool("a", "A.")]);
    const e = await rejection(build([a, b]));
    expect(e).toBeInstanceOf(MCPServerUnreviewedError);
    expect(String(e)).toContain('import { reviewServer } from "@shyftlabs/continuum-tools"');
  });
});
