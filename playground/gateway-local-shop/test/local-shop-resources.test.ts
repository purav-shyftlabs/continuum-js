// Ported from tests/unit/test_local_shop_resources.py @ continuum 2.1.0 (fa2f7de)
// Local-shop MCP resources, the agent's resource fetch, instruction building, MCP server naming
// and CartDebugToolExecutor's cart-total logging.
import type { AddressInfo } from "node:net";
import { LEVELS } from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import { buildNamespacedToolName, type MCPToolArtifact } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { CART_TOOLS, CartDebugToolExecutor, LocalShopAgent } from "../src/agent.ts";
import { defaultConfig, shopConfig } from "../src/config.ts";
import {
  createShopHttpServer,
  getCatalogue,
  getCategories,
  getProductResource,
  PRODUCTS,
  TOOL_NAMES,
} from "../src/server.ts";

type Dict = Record<string, unknown>;
const runs = { numRuns: 20 } as const;

describe("TestServerResourceFunctions", () => {
  it("test_catalogue_returns_all_products", () => {
    const result = JSON.parse(getCatalogue());
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(PRODUCTS.length);
  });

  it("test_catalogue_products_have_required_fields", () => {
    for (const p of JSON.parse(getCatalogue()) as Dict[]) {
      for (const key of ["id", "name", "price", "category", "animal"])
        expect(p).toHaveProperty(key);
    }
  });

  it("test_categories_returns_dict_with_categories_and_animals", () => {
    const result = JSON.parse(getCategories());
    expect(result).toHaveProperty("categories");
    expect(result).toHaveProperty("animals");
  });

  it("test_categories_list_is_sorted", () => {
    const result = JSON.parse(getCategories());
    expect(result.categories).toEqual([...result.categories].sort());
    expect(result.animals).toEqual([...result.animals].sort());
  });

  it("test_categories_contains_expected_values", () => {
    const result = JSON.parse(getCategories());
    expect(result.categories).toEqual(expect.arrayContaining(["food", "toys"]));
    expect(result.animals).toEqual(expect.arrayContaining(["dog", "cat"]));
  });

  it("test_get_product_resource_returns_correct_product", () => {
    const result = JSON.parse(getProductResource("p1"));
    expect(result.id).toBe("p1");
    expect(result.name).toBe("Dog Food (Dry) 5kg");
  });

  it("test_get_product_resource_returns_error_for_unknown_id", () => {
    const ids = new Set(PRODUCTS.map((p) => p.id));
    fc.assert(
      fc.property(
        fc.string().filter((s) => !ids.has(s)),
        (id) => {
          expect(JSON.parse(getProductResource(id))).toHaveProperty("error");
        },
      ),
      runs,
    );
  });

  it("test_get_product_resource_all_products_accessible", () => {
    for (const product of PRODUCTS) {
      expect(JSON.parse(getProductResource(product.id)).id).toBe(product.id);
    }
  });

  it("test_catalogue_and_categories_are_consistent", () => {
    const products = JSON.parse(getCatalogue()) as Dict[];
    const cats = JSON.parse(getCategories());
    expect(new Set(products.map((p) => p.category))).toEqual(new Set(cats.categories));
    expect(new Set(products.map((p) => p.animal))).toEqual(new Set(cats.animals));
  });
});

/** A LocalShopAgent with no services (Python `LocalShopAgent.__new__`). */
function bareAgent(fields: Partial<LocalShopAgent> = {}): LocalShopAgent {
  const instance = Object.create(LocalShopAgent.prototype) as LocalShopAgent;
  return Object.assign(instance, {
    config: defaultConfig,
    _resourceContext: "",
    _container: null,
    _mcpServer: null,
    _toolExecutor: null,
    _agent: null,
    _runner: null,
    _tools: [],
    _initialized: false,
    ...fields,
  });
}

const withServer = (readResource: (uri: string) => Promise<string>) =>
  bareAgent({ _mcpServer: { readResource: vi.fn(readResource) } as never });

describe("TestAgentFetchResources", () => {
  it("test_fetch_resources_sets_resource_context", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.string(), async (catalogue, categories) => {
        const answers = [catalogue, categories];
        const instance = withServer(async () => answers.shift() ?? "");
        await instance._fetchResources();
        expect(instance._resourceContext).toContain("Product catalogue:");
        expect(instance._resourceContext).toContain("Categories:");
        expect(instance._resourceContext).toContain(catalogue);
      }),
      runs,
    );
  });

  it("test_fetch_resources_calls_both_uris", async () => {
    const instance = withServer(async () => "{}");
    await instance._fetchResources();
    const calls = vi.mocked(instance._mcpServer?.readResource as never as () => void).mock.calls;
    expect(calls.map((c) => (c as unknown[])[0])).toEqual(
      expect.arrayContaining(["shop://catalogue", "shop://categories"]),
    );
  });

  it("test_fetch_resources_handles_server_error_gracefully", async () => {
    // Should not raise: logs a warning and continues.
    const instance = withServer(async () => {
      throw new Error("connection refused");
    });
    await instance._fetchResources();
    expect(instance._resourceContext).toBe("");
  });

  it("test_fetch_resources_empty_response_still_sets_context", async () => {
    const instance = withServer(async () => "");
    await instance._fetchResources();
    expect(instance._resourceContext).toContain("Product catalogue:");
    expect(instance._resourceContext).toContain("Categories:");
  });
});

// _fetchResources loads _resourceContext, but _createAgent always uses config.systemInstructions
// verbatim: the resource context is NOT injected. These tests lock in that real behaviour.
describe("TestAgentCreateAgentResourceInjection", () => {
  const buildInstructions = (resourceContext: string): string => {
    const instance = bareAgent({ _resourceContext: resourceContext });
    instance._createAgent();
    return instance._agent?.instructions ?? "";
  };
  const catalogueText = fc
    .array(fc.record({ id: fc.string(), name: fc.string({ minLength: 1 }) }), { minLength: 1 })
    .map((items) => `Product catalogue:\n${JSON.stringify(items)}`);

  it("test_create_agent_uses_base_instructions_when_no_resources", () => {
    expect(buildInstructions("")).toBe(defaultConfig.systemInstructions);
  });

  it("test_create_agent_does_not_inject_resource_context", () => {
    const instructions = buildInstructions("Product catalogue:\n[]\n\nCategories:\n{}");
    expect(instructions).not.toContain("Product catalogue:");
    expect(instructions).not.toContain("Categories:");
  });

  it("test_create_agent_instructions_equal_base_regardless_of_resources", () => {
    fc.assert(
      fc.property(catalogueText, (ctx) => {
        expect(buildInstructions(ctx)).toBe(defaultConfig.systemInstructions);
      }),
      runs,
    );
  });

  it("test_create_agent_base_instructions_present_once", () => {
    const base = defaultConfig.systemInstructions;
    const instructions = buildInstructions("Product catalogue:\n[]");
    expect(instructions.split(base).length - 1).toBe(1);
  });

  it("test_create_agent_does_not_escape_json_braces", () => {
    const instructions = buildInstructions(
      'Product catalogue:\n[{"id": "p1", "name": "Dog Food"}]',
    );
    expect(instructions).not.toContain('{{"id"');
    expect(instructions).not.toContain('"Dog Food"');
  });
});

// With namespacing on, the server name is the prefix of every LLM-facing tool name, so part of the
// identity that policies, pins and capture/inject match. Unset, it falls back to a transport+URL label.
describe("TestMCPServerNaming", () => {
  it("test_connect_mcp_passes_an_explicit_server_name", async () => {
    // Against the real shop server on an ephemeral port rather than a patched constructor.
    const http = createShopHttpServer();
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const { port } = http.address() as AddressInfo;
    const shop = new LocalShopAgent(shopConfig({ mcpUrl: `http://127.0.0.1:${port}/mcp` }));
    try {
      await shop._connectMcp();
      const server = shop._mcpServer;
      expect(server?.name, "MCPServerStreamableHttp was constructed without a name").toBeTruthy();
      expect(server?.nameIsDerived).toBe(false);
      expect(shop.tools.map((t) => t.function.name).sort()).toEqual(
        TOOL_NAMES.map((t) => `shop__${t}`).sort(),
      );
      expect(shop._resourceContext).toContain("Product catalogue:");
    } finally {
      await shop._mcpServer?.cleanup();
      await new Promise((r) => http.close(r));
    }
  });

  it("test_server_name_does_not_embed_the_environment", () => {
    const name = defaultConfig.mcpServerName;
    for (const tool of ["search_products", "get_product", "add_to_cart", "view_cart", "checkout"]) {
      const namespaced = buildNamespacedToolName(name, tool);
      expect(namespaced).toBe(`${name}__${tool}`);
      expect(namespaced.length).toBeLessThanOrEqual(64);
      expect(namespaced).not.toContain("localhost");
      expect(namespaced).not.toContain("8888");
    }
  });
});

// The warning branch is the point of this subclass: it fires when a cart tool returned but its
// totals never reached the LLM. The hook receives the LLM-facing (namespaced) name.
describe("TestCartDebugToolExecutor", () => {
  const executor = () => Object.create(CartDebugToolExecutor.prototype) as CartDebugToolExecutor;
  const artifact = (structured: Dict | null) =>
    ({ structuredContent: structured }) as unknown as MCPToolArtifact;
  const run = (name: string, structured: Dict | null) => {
    const logs = captureLogs({ logger: "continuum.agent" });
    executor().onToolResult(name, "{}", artifact(structured));
    return {
      all: logs.records.map((r) => r.getMessage()),
      warnings: logs.records.filter((r) => r.levelno >= LEVELS.WARNING).map((r) => r.getMessage()),
    };
  };

  it("test_cart_tools_are_tools_the_server_actually_exposes", () => {
    // Every configured cart tool must be a real server tool, or the branch silently never runs.
    for (const name of CART_TOOLS) expect(TOOL_NAMES).toContain(name);
  });

  it("test_warns_when_a_cart_tool_returns_no_totals", () => {
    const { warnings } = run("shop__view_cart", { items: [], message: "Cart is empty" });
    expect(warnings.some((m) => m.includes("NO totals"))).toBe(true);
  });

  it("test_logs_totals_when_a_cart_tool_returns_them", () => {
    fc.assert(
      fc.property(fc.double({ min: 0.01, max: 1e4, noNaN: true }), (total) => {
        const { all } = run("shop__checkout", { total, order_id: "X" });
        expect(all.some((m) => m.includes("sending to LLM"))).toBe(true);
      }),
      runs,
    );
  });

  it("test_non_cart_tools_do_not_trigger_the_cart_branch", () => {
    expect(run("shop__search_products", { results: [] }).warnings).toEqual([]);
  });

  it("test_add_to_cart_is_not_treated_as_a_totals_bearing_tool", () => {
    // add_to_cart legitimately returns no total, so gating it would warn on every add.
    expect(run("shop__add_to_cart", { message: "Added", cart_size: 1 }).warnings).toEqual([]);
  });

  it("test_detection_still_works_when_namespacing_is_disabled", () => {
    const { warnings } = run("view_cart", { items: [] });
    expect(warnings.some((m) => m.includes("NO totals"))).toBe(true);
  });
});
