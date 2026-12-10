// Ported from tests/unit/tools/test_mcp_resources.py @ continuum 2.1.0 (fa2f7de)
// The session-server classes (04-WP3); the function-server stubs are in mcp-resources.test.ts.
import { describe, expect, it } from "vitest";
import { MCPError, MCPServerStreamableHttp } from "../../src/index.js";
import { serve } from "./session-fakes.js";

const makeServer = () =>
  new MCPServerStreamableHttp({ url: "http://localhost:8888/mcp" }, { cacheToolsList: false });

describe("TestMCPServerListResources", () => {
  it("test_list_resources_returns_resources_from_session", async () => {
    const server = makeServer();
    const session = serve(server, []);
    session.listResources.mockResolvedValue({
      resources: [{ uri: "shop://catalogue", name: "catalogue" }],
    });
    const resources = await server.listResources();
    expect(resources).toHaveLength(1);
    expect(String(resources[0]?.uri)).toBe("shop://catalogue");
  });

  it("test_list_resources_returns_multiple", async () => {
    const server = makeServer();
    const session = serve(server, []);
    session.listResources.mockResolvedValue({
      resources: [
        { uri: "shop://catalogue", name: "catalogue" },
        { uri: "shop://categories", name: "categories" },
      ],
    });
    expect(await server.listResources()).toHaveLength(2);
  });

  it("test_list_resources_raises_when_not_connected", async () => {
    const server = makeServer();
    server.session = null;
    await expect(server.listResources()).rejects.toBeInstanceOf(MCPError);
  });

  it("test_list_resources_returns_empty_when_server_has_none", async () => {
    const server = makeServer();
    serve(server, []);
    expect(await server.listResources()).toEqual([]);
  });
});

describe("TestMCPServerReadResource", () => {
  const reading = (contents: Record<string, unknown>[]) => {
    const server = makeServer();
    const session = serve(server, []);
    session.readResource.mockResolvedValue({ contents });
    return { server, session };
  };

  it("test_read_resource_returns_text_content", async () => {
    const payload = JSON.stringify([{ id: "p1", name: "Dog Food" }]);
    const { server } = reading([{ uri: "shop://catalogue", text: payload }]);
    expect(await server.readResource("shop://catalogue")).toBe(payload);
  });

  it("test_read_resource_returns_first_text_item", async () => {
    const { server } = reading([
      { uri: "shop://catalogue", text: "first" },
      { uri: "shop://catalogue", text: "second" },
    ]);
    expect(await server.readResource("shop://catalogue")).toBe("first");
  });

  it("test_read_resource_returns_empty_when_no_contents", async () => {
    const { server } = reading([]);
    expect(await server.readResource("shop://catalogue")).toBe("");
  });

  it("test_read_resource_skips_blob_returns_empty", async () => {
    const blob = Buffer.from("binary data").toString("base64");
    const { server } = reading([{ uri: "shop://image", blob }]);
    expect(await server.readResource("shop://image")).toBe("");
  });

  it("test_read_resource_raises_when_not_connected", async () => {
    const server = makeServer();
    server.session = null;
    await expect(server.readResource("shop://catalogue")).rejects.toBeInstanceOf(MCPError);
  });

  it("test_read_resource_passes_uri_to_session", async () => {
    const { server, session } = reading([{ uri: "shop://categories", text: "{}" }]);
    await server.readResource("shop://categories");
    const [params] = session.readResource.mock.calls[0] as unknown as [{ uri: string }];
    expect(params.uri).toContain("categories");
  });
});
