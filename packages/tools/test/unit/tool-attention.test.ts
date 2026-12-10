// Ported from tests/unit/tools/test_tool_attention.py @ continuum 2.1.0 (fa2f7de)
// The fake pymilvus / sentence_transformers modules become vi.mock of the optional peers; route is
// async. TestToolSummaryRegistry(+Pruning) is in tool-attention-registry.test.ts. The cases needing
// BaseAgent/Handoff (test_always_includes_handoff_tools,
// test_every_builtin_entry_corresponds_to_a_real_tool_name) are in
// packages/agent/test/unit/tool-attention-agent.test.ts; the other two BaseAgent builtins cases are
// in packages/agent/test/unit/tool-attention-builtins.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyToolAttention,
  extractUserQuery,
  ToolAttentionConfig,
  ToolAttentionRouter,
  toolName,
  toolSummary,
} from "../../src/attention/index.js";
import { captureLogs } from "./session-fakes.js";

const fake = vi.hoisted(() => ({
  client: null as unknown,
  clientError: null as Error | null,
  clientArgs: [] as unknown[],
}));
vi.mock("@zilliz/milvus2-sdk-node", () => ({
  DataType: { VarChar: 21 },
  MilvusClient: function MilvusClient(this: unknown, args: unknown) {
    fake.clientArgs.push(args);
    if (fake.clientError) throw fake.clientError;
    return fake.client;
  },
}));
vi.mock("@huggingface/transformers", () => ({
  pipeline: async () => async () => ({ tolist: () => [] }),
}));

type Dict = Record<string, unknown>;
const makeDictTool = (name: string, desc = "", props: Dict = {}): Dict => ({
  type: "function",
  function: { name, description: desc, parameters: { type: "object", properties: props } },
});
// Python's MagicMock tool object: in TS every tool is a plain object, built with a class here.
class ObjTool {
  function: Dict;
  constructor(name: string, desc = "", props: Dict = {}) {
    this.function = { name, description: desc, parameters: { type: "object", properties: props } };
  }
}
const makeContext = (metadata: Dict = {}) => ({ metadata });

beforeEach(() => {
  fake.client = null;
  fake.clientError = null;
  fake.clientArgs = [];
});

describe("TestToolAttentionConfig", () => {
  it("test_defaults", () => {
    const cfg = new ToolAttentionConfig();
    expect(cfg.k).toBe(5);
    expect(cfg.minTools).toBe(10);
    expect(cfg.threshold).toBe(0.0);
    expect(cfg.alwaysPromote).toEqual([]);
    expect(cfg.collectionName).toBe("tool_attention_summaries");
    expect(cfg.embeddingModel).toBe("all-MiniLM-L6-v2");
    expect(cfg.embeddingDim).toBe(384);
  });

  it("test_custom_values", () => {
    const cfg = new ToolAttentionConfig({ k: 3, minTools: 5, alwaysPromote: ["get_cart"] });
    expect(cfg.k).toBe(3);
    expect(cfg.minTools).toBe(5);
    expect(cfg.alwaysPromote).toEqual(["get_cart"]);
  });

  it("test_always_promote_is_independent_per_instance", () => {
    const a = new ToolAttentionConfig();
    const b = new ToolAttentionConfig();
    a.alwaysPromote.push("tool_x");
    expect(b.alwaysPromote).toEqual([]);
  });
});

describe("TestToolSummary", () => {
  it("test_dict_tool_with_inputs", () => {
    const tool = makeDictTool("search_products", "Search catalogue", {
      query: { type: "string" },
      limit: { type: "integer" },
    });
    const [name, summary] = toolSummary(tool);
    expect(name).toBe("search_products");
    for (const s of ["search_products", "Search catalogue", "query", "limit"]) {
      expect(summary).toContain(s);
    }
  });

  it("test_dict_tool_no_inputs", () => {
    const [name, summary] = toolSummary(makeDictTool("get_status", "Get status"));
    expect(name).toBe("get_status");
    expect(summary).toContain("Get status");
    expect(summary).not.toContain("Inputs");
  });

  it("test_object_tool", () => {
    const tool = new ObjTool("add_to_cart", "Add item", { product_id: { type: "string" } });
    const [name, summary] = toolSummary(tool as unknown as Dict);
    expect(name).toBe("add_to_cart");
    expect(summary).toContain("add_to_cart");
    expect(summary).toContain("product_id");
  });

  it("test_empty_description", () => {
    const [name, summary] = toolSummary(makeDictTool("noop", ""));
    expect(name).toBe("noop");
    expect(summary).toContain("noop");
  });

  it("test_dict_tool_with_none_parameters_does_not_crash", () => {
    const tool = {
      type: "function",
      function: { name: "broken", description: "x", parameters: null },
    };
    expect(toolSummary(tool)[0]).toBe("broken");
  });

  it("test_dict_tool_with_missing_parameters_key", () => {
    const tool = { type: "function", function: { name: "minimal", description: "desc" } };
    const [name, summary] = toolSummary(tool);
    expect(name).toBe("minimal");
    expect(summary).toContain("desc");
  });
});

describe("TestToolAttentionRouterInitialize", () => {
  it("test_initialize_calls_registry_with_tool_defs", async () => {
    const router = new ToolAttentionRouter(new ToolAttentionConfig({ k: 3, minTools: 3 }));
    const init = vi.spyOn(router._registry, "initialize").mockResolvedValue();
    const tools = [makeDictTool("search", "Search"), makeDictTool("buy", "Buy")];
    await router.initialize(tools);
    expect(init).toHaveBeenCalledExactlyOnceWith(tools);
    expect(router._initialized).toBe(true);
  });

  it("test_initialized_flag_set_even_if_registry_fails", async () => {
    const router = new ToolAttentionRouter(new ToolAttentionConfig());
    vi.spyOn(router._registry, "initialize").mockResolvedValue();
    await router.initialize([makeDictTool("x", "x")]);
    expect(router._registry.ready).toBe(false);
    expect(router._initialized).toBe(true);
  });
});

describe("TestToolName", () => {
  it("test_dict_tool", () => {
    expect(toolName(makeDictTool("search_products", ""))).toBe("search_products");
  });
  it("test_object_tool", () => {
    expect(toolName(new ObjTool("add_to_cart", ""))).toBe("add_to_cart");
  });
  it("test_empty_dict", () => {
    expect(toolName({})).toBe("");
  });
});

describe("TestExtractUserQuery", () => {
  it("test_simple_user_message", () => {
    const messages = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "find me dog food" },
    ];
    expect(extractUserQuery(messages)).toBe("find me dog food");
  });
  it("test_returns_most_recent_user_message", () => {
    const messages = [
      { role: "user", content: "first message" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "second message" },
    ];
    expect(extractUserQuery(messages)).toBe("second message");
  });
  it("test_content_as_list", () => {
    const messages = [{ role: "user", content: [{ type: "text", text: "find dog food" }] }];
    expect(extractUserQuery(messages)).toBe("find dog food");
  });
  it("test_no_user_message_returns_empty", () => {
    expect(extractUserQuery([{ role: "system", content: "You are helpful." }])).toBe("");
  });
  it("test_empty_messages", () => {
    expect(extractUserQuery([])).toBe("");
  });
});

/** A router whose registry is ready and whose search returns `searchReturns`. */
function makeRouterWithMockRegistry(
  searchReturns: string[],
  { k = 5, minTools = 3, alwaysPromote = [] as string[] } = {},
) {
  const router = new ToolAttentionRouter(new ToolAttentionConfig({ k, minTools, alwaysPromote }));
  router._initialized = true;
  router._registry._ready = true;
  const search = vi.spyOn(router._registry, "search").mockResolvedValue(searchReturns);
  return { router, search };
}
const warnings = () => captureLogs(["continuum.tools.tool_attention.router"]);
const msgs = (query = "find dog food") => [{ role: "user", content: query }];
const tools = (names: string[]) => names.map((n) => makeDictTool(n, `Does ${n}`));
const names = (result: Dict[] | null) => (result ?? []).map(toolName);

describe("TestToolAttentionRouterRoute", () => {
  it("test_returns_none_when_not_initialized", async () => {
    const router = new ToolAttentionRouter(new ToolAttentionConfig({ minTools: 3 }));
    expect(await router.route(msgs(), tools(["a", "b", "c", "d"]), makeContext())).toBeNull();
  });

  it("test_returns_none_below_min_tools", async () => {
    const { router } = makeRouterWithMockRegistry(["a"], { minTools: 10 });
    expect(await router.route(msgs(), tools(["a", "b", "c"]), makeContext())).toBeNull();
  });

  it("test_returns_none_when_no_user_query", async () => {
    const { router } = makeRouterWithMockRegistry(["a", "b"]);
    const messages = [{ role: "system", content: "You are helpful." }];
    expect(await router.route(messages, tools(["a", "b", "c", "d"]), makeContext())).toBeNull();
  });

  it("test_filters_to_routed_tools", async () => {
    const { router } = makeRouterWithMockRegistry(["search", "add_to_cart"]);
    const all = tools(["search", "add_to_cart", "checkout", "get_cart", "delete"]);
    const n = names(await router.route(msgs(), all, makeContext()));
    expect(n).toContain("search");
    expect(n).toContain("add_to_cart");
    expect(n).not.toContain("checkout");
    expect(n).not.toContain("delete");
  });

  it("test_always_includes_think_tool", async () => {
    const { router } = makeRouterWithMockRegistry(["search"]);
    const all = tools(["search", "add_to_cart", "think", "checkout", "get_cart"]);
    expect(names(await router.route(msgs(), all, makeContext()))).toContain("think");
  });

  it("test_does_not_promote_the_foreign_transfer_to_prefix", async () => {
    const { router } = makeRouterWithMockRegistry(["search"]);
    const all = tools(["search", "transfer_to_billing", "checkout", "get_cart", "delete"]);
    expect(names(await router.route(msgs(), all, makeContext()))).not.toContain(
      "transfer_to_billing",
    );
  });

  it("test_always_promote_config_respected", async () => {
    const { router } = makeRouterWithMockRegistry(["search"], { alwaysPromote: ["get_cart"] });
    const all = tools(["search", "get_cart", "checkout", "delete", "update"]);
    expect(names(await router.route(msgs(), all, makeContext()))).toContain("get_cart");
  });

  it("test_warns_when_always_promote_matches_no_tool", async () => {
    const { router } = makeRouterWithMockRegistry(["search"], { alwaysPromote: ["read_file"] });
    const logs = warnings();
    await router.route(
      msgs(),
      tools(["search", "get_cart", "checkout", "delete", "update"]),
      makeContext(),
    );
    expect(
      logs.warnings().some((m) => m.includes("read_file") && m.includes("always_promote")),
    ).toBe(true);
  });

  it("test_the_advice_does_not_assert_namespacing_as_a_fact", async () => {
    const { router } = makeRouterWithMockRegistry(["search"], { alwaysPromote: ["read_file"] });
    const logs = warnings();
    await router.route(
      msgs(),
      tools(["search", "get_cart", "checkout", "delete", "update"]),
      makeContext(),
    );
    const matching = logs.warnings().filter((m) => m.includes("always_promote"));
    expect(matching).toHaveLength(1);
    expect(matching[0]).toContain("namespace_tools");
    expect(matching[0]).not.toContain("MCP tool names are namespaced");
  });

  it("test_no_warning_when_always_promote_entries_all_match", async () => {
    const { router } = makeRouterWithMockRegistry(["search"], { alwaysPromote: ["get_cart"] });
    const logs = warnings();
    await router.route(
      msgs(),
      tools(["search", "get_cart", "checkout", "delete", "update"]),
      makeContext(),
    );
    expect(logs.warnings().filter((m) => m.includes("always_promote"))).toEqual([]);
  });

  it("test_builtin_always_promote_names_are_never_reported_unmatched", async () => {
    const { router } = makeRouterWithMockRegistry(["search"]);
    const logs = warnings();
    await router.route(
      msgs(),
      tools(["search", "get_cart", "checkout", "delete", "update"]),
      makeContext(),
    );
    expect(logs.warnings().filter((m) => m.includes("always_promote"))).toEqual([]);
  });

  it("test_warns_when_search_returns_names_that_are_not_live_tools", async () => {
    const { router } = makeRouterWithMockRegistry(["shop__search", "search", "get_product"]);
    const logs = warnings();
    await router.route(
      msgs(),
      tools(["shop__search", "shop__cart", "checkout", "delete", "update"]),
      makeContext(),
    );
    expect(
      logs.warnings().filter((m) => m.includes("get_product") && m.includes("search")),
    ).not.toEqual([]);
  });

  it("test_no_stale_warning_when_every_routed_name_is_live", async () => {
    const { router } = makeRouterWithMockRegistry(["shop__search", "shop__cart"]);
    const logs = warnings();
    await router.route(
      msgs(),
      tools(["shop__search", "shop__cart", "checkout", "delete", "update"]),
      makeContext(),
    );
    expect(logs.warnings().filter((m) => m.toLowerCase().includes("stale"))).toEqual([]);
  });

  it("test_stores_promoted_set_in_context_metadata", async () => {
    const { router } = makeRouterWithMockRegistry(["search", "add_to_cart"]);
    const ctx = makeContext({});
    await router.route(
      msgs(),
      tools(["search", "add_to_cart", "checkout", "get_cart", "delete"]),
      ctx,
    );
    const promoted = ctx.metadata.promoted_tools as Set<string>;
    expect(promoted.has("search")).toBe(true);
    expect(promoted.has("add_to_cart")).toBe(true);
  });

  it("test_k_is_capped_at_total_tools", async () => {
    const { router, search } = makeRouterWithMockRegistry([], { k: 100 });
    await router.route(msgs(), tools(["a", "b", "c"]), makeContext());
    expect(search.mock.calls[0]?.[1]).toBe(3);
  });
});

describe("TestApplyToolAttention", () => {
  const makeAgent = (toolAttention: ToolAttentionConfig | null, all?: Dict[]) => {
    const list =
      all ?? Array.from({ length: 12 }, (_, i) => makeDictTool(`tool_${i}`, `Tool ${i}`));
    return {
      config: { toolAttention },
      metadata: {} as Dict,
      model: "",
      getToolsForLlm: () => list,
    };
  };
  const routerReturning = (route: () => Promise<Dict[] | null>) => {
    const router = new ToolAttentionRouter(new ToolAttentionConfig({ minTools: 5 }));
    router._initialized = true;
    vi.spyOn(router, "route").mockImplementation(route);
    return router;
  };

  it("test_returns_none_when_tool_attention_not_configured", async () => {
    expect(await applyToolAttention(makeAgent(null), msgs(), makeContext())).toBeNull();
  });

  it("test_creates_router_on_first_call", async () => {
    const agent = makeAgent(new ToolAttentionConfig({ minTools: 5 }));
    fake.clientError = new Error("no milvus here");
    await applyToolAttention(agent, msgs(), makeContext());
    expect(fake.clientArgs).toHaveLength(1); // one router, initialized once
    expect(agent.metadata._tool_attention_router).toBeInstanceOf(ToolAttentionRouter);
  });

  it("test_reuses_router_on_subsequent_calls", async () => {
    const agent = makeAgent(new ToolAttentionConfig({ minTools: 5 }));
    const router = routerReturning(async () => [makeDictTool("search", "")]);
    const init = vi.spyOn(router, "initialize");
    agent.metadata._tool_attention_router = router;
    await applyToolAttention(agent, msgs(), makeContext());
    await applyToolAttention(agent, msgs(), makeContext());
    expect(init).not.toHaveBeenCalled();
  });

  it("test_returns_none_on_routing_exception", async () => {
    const agent = makeAgent(new ToolAttentionConfig({ minTools: 5 }));
    agent.metadata._tool_attention_router = routerReturning(async () => {
      throw new Error("unexpected error");
    });
    expect(await applyToolAttention(agent, msgs(), makeContext())).toBeNull();
  });

  it("test_returns_filtered_tools_from_router", async () => {
    const agent = makeAgent(new ToolAttentionConfig({ minTools: 5 }));
    const filtered = [makeDictTool("search", ""), makeDictTool("add_to_cart", "")];
    agent.metadata._tool_attention_router = routerReturning(async () => filtered);
    expect(await applyToolAttention(agent, msgs(), makeContext())).toBe(filtered);
  });

  it("test_returns_none_when_router_route_returns_none", async () => {
    const agent = makeAgent(new ToolAttentionConfig({ minTools: 100 }));
    agent.metadata._tool_attention_router = routerReturning(async () => null);
    expect(await applyToolAttention(agent, msgs(), makeContext())).toBeNull();
  });
});
