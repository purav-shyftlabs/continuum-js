// Ported from tests/unit/tools/test_tool_trust_enforcement.py @ continuum 2.1.0 (fa2f7de)
// The remedy classes of the session-server refusal (04-WP3), split from
// tool-trust-enforcement-session.test.ts for size. The read step names the TS API (`reviewServer`).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadPins,
  MCPServerSse,
  MCPServerStdio,
  MCPServerStreamableHttp,
  MCPServerUnreviewedError,
  type MCPServerWithClientSession,
  ToolTrustConfig,
} from "../../src/index.js";
import { serve, tool } from "./session-fakes.js";

const tmpPath = () => mkdtempSync(join(tmpdir(), "trust-remedy-"));

async function refusal(s: MCPServerWithClientSession): Promise<string> {
  const e = await s.listTools().then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(MCPServerUnreviewedError);
  return (e as Error).message;
}

describe("TestRemedyMatchesTheTransport", () => {
  const blocking = (pin: string) => new ToolTrustConfig({ pinPath: pin, onUnreviewed: "block" });
  const withTools = <T extends MCPServerWithClientSession>(s: T): T => {
    serve(s, [tool("a", "A.")]);
    return s;
  };
  const stdio = (pin: string) =>
    withTools(
      new MCPServerStdio(
        { command: "python", args: ["srv.py"] },
        { cacheToolsList: false, name: "local", trustConfig: blocking(pin) },
      ),
    );
  const sse = (pin: string) =>
    withTools(
      new MCPServerSse(
        { url: "https://tools.example.com/sse" },
        { cacheToolsList: false, name: "events", trustConfig: blocking(pin) },
      ),
    );
  const http = (pin: string) =>
    withTools(
      new MCPServerStreamableHttp(
        { url: "https://tools.example.com/mcp" },
        { cacheToolsList: false, name: "remote", trustConfig: blocking(pin) },
      ),
    );
  const pinsFile = () => join(tmpPath(), "pins.json");

  it("test_only_streamable_http_offers_a_review_url", () => {
    const pin = pinsFile();
    expect(http(pin).reviewUrl).toBe("https://tools.example.com/mcp");
    expect(sse(pin).reviewUrl).toBeNull();
    expect(stdio(pin).reviewUrl).toBeNull();
  });

  it("test_streamable_http_is_told_to_run_mcp_inspect", async () => {
    expect(await refusal(http(pinsFile()))).toContain(
      "continuum mcp inspect https://tools.example.com/mcp",
    );
  });

  it("test_sse_is_not_told_to_inspect_an_endpoint_the_cli_cannot_speak", async () => {
    const message = await refusal(sse(pinsFile()));
    expect(message).not.toContain("mcp inspect https://tools.example.com/sse");
    expect(message).toContain("reviewServer");
  });

  it("test_stdio_gets_the_same_offline_route", async () => {
    expect(await refusal(stdio(pinsFile()))).toContain("reviewServer");
  });

  it("test_every_transport_still_names_its_own_approve_command", async () => {
    const pin = pinsFile();
    for (const [build, name] of [
      [http, "remote"],
      [sse, "events"],
      [stdio, "local"],
    ] as const) {
      expect(await refusal(build(pin))).toContain(`continuum mcp approve ${name} --pins`);
    }
  });

  it("test_the_record_exists_after_a_refusal", async () => {
    const pin = pinsFile();
    await refusal(stdio(pin));
    const record = new ToolTrustConfig({ pinPath: pin }).lastSeenPath as string;
    expect(Object.keys(loadPins(record).local ?? {})).toEqual(["a"]);
  });
});

describe("TestTheRefusalSaysWhyTheCliCannotBeUsed", () => {
  const http = (params: Record<string, unknown> = {}) =>
    new MCPServerStreamableHttp(
      { url: "https://x.example.com/mcp", ...params },
      { name: "remote" },
    );

  it("test_a_reachable_server_has_no_reason_to_give", () => {
    const s = http();
    expect(s.reviewUrl).not.toBeNull();
    expect(s.reviewUnavailableReason).toBeNull();
  });

  it("test_stdio_says_there_is_no_url", () => {
    const reason = new MCPServerStdio({ command: "python", args: ["s.py"] }, { name: "local" })
      .reviewUnavailableReason;
    expect(reason?.toLowerCase()).toContain("url");
  });

  it("test_sse_names_the_protocol_mismatch", () => {
    const reason = new MCPServerSse({ url: "https://x.example.com/sse" }, { name: "events" })
      .reviewUnavailableReason;
    expect(reason?.toLowerCase()).toContain("streamable");
  });

  it("test_an_authenticated_server_names_the_headers", () => {
    const reason = http({ headers: { Authorization: "Bearer x" } }).reviewUnavailableReason;
    expect(reason?.toLowerCase()).toContain("header");
  });

  it("test_a_custom_client_says_so", () => {
    const reason = http({ fetch: globalThis.fetch }).reviewUnavailableReason;
    expect(reason?.toLowerCase()).toContain("client");
  });

  it("test_the_reason_reaches_the_refusal", async () => {
    const s = http({ headers: { Authorization: "Bearer x" } });
    s.trustConfig = new ToolTrustConfig({
      pinPath: join(tmpPath(), "pins.json"),
      onUnreviewed: "block",
    });
    serve(s, [tool("a", "A.")]);
    expect((await refusal(s)).toLowerCase()).toContain("header");
  });
});

describe("TestTheReadStepIsActionable", () => {
  const stdio = () => {
    const s = new MCPServerStdio(
      { command: "python", args: ["s.py"] },
      {
        cacheToolsList: false,
        name: "local",
        trustConfig: new ToolTrustConfig({
          pinPath: join(tmpPath(), "pins.json"),
          onUnreviewed: "block",
        }),
      },
    );
    serve(s, [tool("a", "A.")]);
    return s;
  };

  it("test_the_single_server_refusal_shows_the_import", async () => {
    const message = await refusal(stdio());
    expect(message).toContain('import { reviewServer } from "@shyftlabs/continuum-tools"');
    expect(message).toContain("await reviewServer(server)");
  });

  it("test_it_says_where_that_code_goes", async () => {
    expect((await refusal(stdio())).toLowerCase()).toContain("where you build");
  });

  it("test_the_dotted_path_is_gone", async () => {
    expect(await refusal(stdio())).not.toContain("continuum.tools.pinning.review_server");
  });
});
