// TS-only: the Hono web app against the real Python FastAPI app. fixtures/web-routes.json holds the
// Python app's responses over a stubbed agent (gen_fixtures.py); the same stubs drive the TS app,
// and every route must answer with the same status, headers and JSON (snake_case keys) or SSE bytes.
// A second test runs a scripted shopping session end to end: real MCP server, real agent, LLM mocked.
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { AgentRunner, EventType, RunnerConfig } from "@continuum/agent";
import { fakeToolCall } from "@continuum/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalShopAgent } from "../src/agent.ts";
import { shopConfig } from "../src/config.ts";
import { createShopHttpServer } from "../src/server.ts";
import { viewCart } from "../src/shop.ts";
import { app, state } from "../src/web.ts";

type Dict = Record<string, unknown>;
interface Recorded {
  method: string;
  path: string;
  body: Dict | null;
  status: number;
  content_type: string;
  headers: Record<string, string>;
  json: Dict | null;
  text: string | null;
}
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/web-routes.json", import.meta.url), "utf8"),
) as {
  streams: Record<string, [string, Dict][] | string>;
  entries: [string, string, unknown][];
  cases: Record<string, Recorded[]>;
};

/** The TS app tells you to run `pnpm server`, not `python server.py`. */
const tsCommand = (s: string): string => s.replaceAll("python server.py", "pnpm server");

const original = { ...state };
afterEach(() => Object.assign(state, original));

/** The same stub agent gen_fixtures.py builds for the Python app. */
function stubShop(stream: [string, Dict][] | string, memoryFails = false): LocalShopAgent {
  const fail = async () => {
    if (memoryFails) throw new Error("row vanished");
  };
  const memory = {
    isEnabled: true,
    getAll: async () => {
      await fail();
      return fixture.entries.map(([id, memory, metadata]) => ({ id, memory, metadata }));
    },
    delete: fail,
    markReviewed: fail,
    deleteAll: fail,
  };
  const shop = Object.create(LocalShopAgent.prototype) as LocalShopAgent;
  return Object.assign(shop, {
    config: shopConfig(),
    _initialized: true,
    _mcpServer: null,
    _toolExecutor: null,
    _agent: {},
    _tools: ["search_products", "view_cart"].map((n) => ({ function: { name: `shop__${n}` } })),
    _container: {
      sessionClient: { isEnabled: true, getOrCreateSession: async () => "sess-1" },
      memoryClient: memory,
    },
    _runner: {
      _sessionService: {
        loadToolContextState: async () => ({ set: () => {} }),
        saveToolContextState: async () => {},
      },
      run: async () => ({ content: "Here you go" }),
      runStream: async function* () {
        if (typeof stream === "string") throw new Error(stream);
        for (const [name, data] of stream) {
          yield { type: EventType[name as keyof typeof EventType], data };
        }
      },
    },
  });
}

async function replay(expected: Recorded[]): Promise<void> {
  for (const r of expected) {
    const res = await app.request(r.path, {
      method: r.method,
      ...(r.body
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(r.body) }
        : {}),
    });
    const where = `${r.method} ${r.path} ${JSON.stringify(r.body)}`;
    expect(res.status, where).toBe(r.status);
    expect(res.headers.get("content-type")?.split(";")[0], where).toBe(
      r.content_type.split(";")[0],
    );
    for (const [k, v] of Object.entries(r.headers)) expect(res.headers.get(k), where).toBe(v);
    if (r.json === null) {
      expect(await res.text(), where).toBe(tsCommand(r.text ?? ""));
    } else if (r.status === 422) {
      expect(Object.keys((await res.json()) as Dict), where).toEqual(Object.keys(r.json));
    } else {
      expect(await res.json(), where).toEqual(JSON.parse(tsCommand(JSON.stringify(r.json))));
    }
  }
}

describe("web routes match the Python app", () => {
  for (const [name, expected] of Object.entries(fixture.cases)) {
    it(name, async () => {
      state.initError = name === "init_error" ? "connection refused" : null;
      const stream = fixture.streams[name] ?? fixture.streams.tools ?? [];
      state.agent =
        name.startsWith("not_") || name === "init_error"
          ? null
          : stubShop(stream, name === "memory_fails");
      await replay(expected);
    });
  }

  it("GET / serves public/index.html", async () => {
    const res = await app.request("/");
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await res.text()).toBe(
      readFileSync(new URL("../public/index.html", import.meta.url), "utf8"),
    );
  });
});

describe("scripted session", () => {
  it("shops through the Hono app with a mocked LLM and the real MCP server", async () => {
    const http = createShopHttpServer();
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const { port } = http.address() as AddressInfo;
    const shop = new LocalShopAgent(
      shopConfig({
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        enableMemory: false,
        enableSession: false,
      }),
    );
    // Turn 1 searches then adds p5; turn 2 (streamed) views the cart.
    const replies = [
      { tool_calls: [fakeToolCall("shop__search_products", { query: "toy", animal: "dog" })] },
      { tool_calls: [fakeToolCall("shop__add_to_cart", { product_id: "p5", quantity: 2 })] },
      { content: "Added the tennis balls." },
    ];
    const llmClient = {
      isEnabled: true,
      chat: vi.fn(async () => ({ content: null, usage: null, model: "m", ...replies.shift() })),
      chatStream: vi.fn(async function* () {
        if (llmClient.chatStream.mock.calls.length === 1) {
          yield { tool_calls: [fakeToolCall("shop__view_cart", {})] };
        } else {
          yield { content: "Your cart " };
          yield { content: "has 2 items." };
        }
      }),
    };
    try {
      await shop._connectMcp();
      shop._createAgent();
      const nullServices = { llmClient: null, memoryClient: null, sessionClient: null };
      shop._runner = new AgentRunner({
        container: nullServices as never,
        llmClient: llmClient as never,
        toolExecutor: shop._toolExecutor,
        config: new RunnerConfig({ persistState: false, defaultMaxTurns: 10 }),
      });
      shop._runner.registerAgent(shop._agent as never);
      shop._initialized = true;
      state.agent = shop;

      const body = { message: "add two tennis balls", user_id: "u-1", conversation_id: "c-1" };
      const post = (path: string, b: Dict) =>
        app.request(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(b),
        });
      expect(await (await post("/chat", body)).json()).toEqual({
        response: "Added the tennis balls.",
      });
      // The executor injected the cart session id "<user>:<conversation>" the LLM never saw.
      expect(viewCart("u-1:c-1")).toMatchObject({ item_count: 1, total: 13.98 });

      const status = (await (await app.request("/status")).json()) as Dict;
      expect(Object.keys(status)).toEqual(["ready", "error", "tools"]);
      expect(status.ready).toBe(true);

      const text = await (
        await post("/chat/stream", { ...body, message: "what's in my cart?" })
      ).text();
      const events = text
        .split("\n\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l.replace(/^data: /, "")) as Dict);
      expect(events.map((e) => e.type)).toEqual([
        "start",
        "tool_call",
        "tool_call",
        "content",
        "content",
        "done",
      ]);
      expect(events[0]).toEqual({ type: "start", session_id: null, user_id: "u-1" });
      expect(events[1]).toEqual({
        type: "tool_call",
        tool_name: "shop__view_cart",
        status: "start",
      });
      expect(
        events
          .slice(3, 5)
          .map((e) => e.content)
          .join(""),
      ).toBe("Your cart has 2 items.");
    } finally {
      await shop._mcpServer?.cleanup();
      await new Promise((r) => http.close(r));
    }
  });
});
