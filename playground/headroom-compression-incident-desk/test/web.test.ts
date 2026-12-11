// TS-only: the incident desk has no Python pytest file. Drives every web.py route through the Hono
// app: the real IncidentAgent, AgentRunner, LLMClient and Headroom compressor, the real MCP tool
// server (in process), a scripted LLM provider and a stubbed Headroom sidecar. Key sets and the
// not-connected payloads come from the real Python app (test/fixtures/python.json).
import { createHash } from "node:crypto";
import type { IContainer } from "@shyftlabs/continuum-core";
import { resetHeadroomCompressor } from "@shyftlabs/continuum-headroom";
import {
  LLMClient,
  LLMResponse,
  type ProviderLike,
  registerProvider,
  StreamChunk,
} from "@shyftlabs/continuum-llm";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { IncidentAgent } from "../src/agent.ts";
import { incidentConfig, SIDECAR_BASE } from "../src/config.ts";
import { GROUND_TRUTH } from "../src/data.ts";
import { createMcpApp } from "../src/server.ts";
import { createApp, HTML_PAGE, type WebState } from "../src/web.ts";
import python from "./fixtures/python.json" with { type: "json" };

type Dict = Record<string, unknown>;
const pyWeb = python.web;
const keys = (o: unknown): string[] => Object.keys(o as object).sort();

// --- stubbed sidecar: crushes big tool results to a CCR marker, serves the originals ---------
const originals = new Map<string, string>();
const sidecar = new Hono();
sidecar.get("/health", (c) => c.json({ version: "stub", config: { disable_kompress: true } }));
sidecar.post("/v1/compress", async (c) => {
  const { messages } = (await c.req.json()) as { messages: Dict[] };
  const size = (ms: Dict[]) => Math.ceil(JSON.stringify(ms).length / 4);
  const hashes: string[] = [];
  const out = messages.map((m) => {
    const content = typeof m.content === "string" ? m.content : "";
    if (m.role !== "tool" || content.length < 2000) return m;
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 24); // content-keyed, like CCR
    originals.set(hash, content);
    hashes.push(hash);
    const n = content.split("\n").length;
    return { ...m, content: `[${n} lines compressed to 1. Retrieve more: hash=${hash}]` };
  });
  const [before, after] = [size(messages), size(out)];
  return c.json({
    messages: out,
    tokens_before: before,
    tokens_after: after,
    tokens_saved: before - after,
    compression_ratio: after / before,
    transforms_applied: hashes.length ? ["router:log:0.01"] : [],
    ccr_hashes: hashes,
  });
});
sidecar.get("/v1/retrieve/:hash", (c) =>
  c.json({ original_content: originals.get(c.req.param("hash")) ?? "" }),
);

const mcp = createMcpApp();
const realFetch = globalThis.fetch;
const routedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  if (req.url.startsWith(SIDECAR_BASE)) return sidecar.fetch(req); // Hono routes on the path only
  if (req.url.startsWith("http://incident.test/")) return mcp.fetch(req);
  return realFetch(req);
}) as typeof fetch;

// --- scripted LLM: calls the tool the question names, retrieves markers, answers from data ----
function step(messages: Dict[]): Dict {
  const last = messages.at(-1) ?? {};
  const content = String(last.content ?? "");
  const call = (name: string, args: Dict) => ({
    content: null,
    tool_calls: [
      {
        id: `call_${messages.length}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  if (last.role === "user") {
    if (content.includes("orders")) return call("incident__query_orders_db", {});
    if (content.includes("logs"))
      return call("incident__fetch_logs", {
        service: content.includes("payments") ? "payments-svc" : "checkout-api",
      });
    const rb = messages.find((m) => String(m.content ?? "").includes("PROVIDED CONTEXT"));
    return { content: rb ? `Runbook ${/RB-\d+/.exec(String(rb.content))?.[0]}.` : "Hello." };
  }
  const hash = /hash=([0-9a-f]{24})/.exec(content)?.[1];
  if (hash) return call("continuum_headroom_retrieve", { hash });
  const token = /[A-Z]+-[A-Z]+-\d{4}/.exec(content)?.[0];
  const count = /"count": (\d+)/.exec(content)?.[1];
  return { content: token ? `The token is ${token}.` : `${count} orders failed.` };
}

const provider: ProviderLike = {
  acomplete: async (messages) =>
    LLMResponse.parse({
      model: "gpt-4o-mini",
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      ...step(messages as Dict[]),
    }),
  astream: async function* (messages) {
    const r = step(messages as Dict[]);
    if (r.tool_calls) yield StreamChunk.parse({ tool_calls: r.tool_calls });
    else for (const w of String(r.content).split(/(?= )/)) yield StreamChunk.parse({ content: w });
    yield StreamChunk.parse({ finish_reason: "stop", is_finished: true });
  },
};

const nullContainer = new Proxy({}, { get: () => null }) as unknown as IContainer;
let state: WebState;
let app: Hono;

beforeAll(async () => {
  vi.stubGlobal("fetch", routedFetch);
  registerProvider("gpt-4o-mini", () => provider);
  const agent = new IncidentAgent(incidentConfig({ mcpUrl: "http://incident.test/mcp" }), {
    runnerOptions: {
      container: nullContainer,
      llmClient: new LLMClient({ enableLangfuse: false }),
    },
  });
  await agent.initialize();
  state = { agent, initError: null, sidecarDead: false };
  app = createApp(state);
});
afterAll(async () => {
  await state.agent?.close();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.stubGlobal("fetch", routedFetch); // re-stubbed per test: the config restores globals after each
  overrideSettings({
    headroomEnabled: true,
    headroomMode: "endpoint",
    headroomApiBase: SIDECAR_BASE,
    headroomFailOpen: true,
    contextManagementEnabled: false,
    smartGatewayUrl: null,
  });
  resetHeadroomCompressor();
});

const post = (path: string, body?: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function expectGlassbox(box: Dict): void {
  expect(keys(box)).toEqual(keys(pyWeb.glassbox));
  expect(keys(box.sidecar_delta)).toEqual(keys(pyWeb.glassbox.sidecar_delta));
  if (box.last_call) expect(keys(box.last_call)).toEqual(keys(pyWeb.glassbox.last_call));
  for (const m of box.messages_before as Dict[])
    expect(
      keys(m).every((k) =>
        ["role", "content", "content_len", "tool_calls", "tool_call_id"].includes(k),
      ),
    ).toBe(true);
}

describe("web routes (scripted session)", () => {
  it("GET / serves the page extracted from web.py", async () => {
    const res = await app.request("/");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toBe(HTML_PAGE);
    for (const [label] of python.scenarios) expect(HTML_PAGE).toContain(label as string);
  });

  it("GET /sidecar: up, and pointed dead", async () => {
    expect(keys(await (await app.request("/sidecar")).json())).toEqual(pyWeb.sidecar_up);
    vi.stubGlobal("fetch", (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch);
    const down = (await (await app.request("/sidecar")).json()) as Dict;
    vi.stubGlobal("fetch", routedFetch);
    expect(keys(down)).toEqual(pyWeb.sidecar_down);
    expect(down.up).toBe(false);
  });

  it("POST /chat: SmartCrusher-style scenario 1 answers from the tool rows", async () => {
    const body = (await (
      await post("/chat", { message: "Query the orders database for failed orders." })
    ).json()) as Dict;
    expect(keys(body)).toEqual(pyWeb.not_ready.chat);
    expect(body.response).toBe(`${GROUND_TRUTH.orders.failed_count} orders failed.`);
    expect(body.tools_called).toEqual(["incident__query_orders_db"]);
    expectGlassbox(body.headroom as Dict);
  });

  it("POST /chat: logs + CCR retrieve recovers the needle (scenario 2)", async () => {
    const body = (await (
      await post("/chat", { message: "Fetch the checkout-api logs" })
    ).json()) as Dict;
    const box = body.headroom as Dict;
    expectGlassbox(box);
    expect(body.response).toContain(GROUND_TRUTH.tokens["checkout-api"]);
    expect(body.tools_called).toEqual(["incident__fetch_logs"]);
    const retrieves = body.retrieve_calls as Dict[];
    expect(retrieves).toHaveLength(1);
    expect(keys(retrieves[0])).toEqual(["chars", "hash"]);
    expect(retrieves[0]?.chars).toBeGreaterThan(50_000); // the full original came back
    expect(box.new_hashes).toEqual([retrieves[0]?.hash]);
    expect((box.last_call as Dict).transforms).toEqual(["router:log:0.01"]);
  });

  it("POST /chat-stream: ndjson tokens, tool events and a done glassbox (scenario 7)", async () => {
    const res = await post("/chat-stream", { message: "Fetch the payments-svc logs" });
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    const events = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Dict);
    expect(events.map((e) => e.type)).toContain("tool");
    expect(events.map((e) => e.type)).toContain("token");
    const done = events.at(-1) as Dict;
    expect(keys(done)).toEqual(keys(pyWeb.not_ready.chat_stream[0]));
    expect(done.response).toContain(GROUND_TRUTH.tokens["payments-svc"]);
    expect(done.retrieve_calls).toEqual([]);
    expectGlassbox(done.headroom as Dict);
  });

  it("POST /chat-rag: the runbook text rides in rag_context, uncompressed (scenario 10)", async () => {
    const body = (await (await post("/chat-rag")).json()) as Dict;
    expect(keys(body)).toEqual(pyWeb.not_ready.chat_rag);
    expect(body.response).toContain(GROUND_TRUTH.runbook_id);
    expect(body.tools_called).toEqual([]);
    const box = body.headroom as Dict;
    const rag = (box.messages_after as Dict[]).find((m) =>
      String(m.content).includes("PROVIDED CONTEXT"),
    );
    expect(rag).toBeDefined();
    expect(state.agent?.initialized && (state.agent as IncidentAgent).config.agentName).toBe(
      "incident-desk",
    );
  });

  it("GET /messages-dump: raw before/after and stats; disabled → {enabled: false}", async () => {
    await post("/chat", { message: "Fetch the checkout-api logs" });
    const dump = (await (await app.request("/messages-dump")).json()) as Dict;
    expect(keys(dump)).toEqual(keys(pyWeb.messages_dump));
    expect(keys(dump.stats)).toEqual(keys(pyWeb.messages_dump.stats));
    overrideSettings({ headroomEnabled: false });
    expect(await (await app.request("/messages-dump")).json()).toEqual(
      pyWeb.messages_dump_disabled,
    );
    const body = (await (
      await post("/chat", { message: "Query the orders database" })
    ).json()) as Dict;
    expect(body.headroom).toEqual(pyWeb.glassbox_disabled);
  });

  it("POST /sidecar-toggle: dead sidecar fails open (scenario 5), restore", async () => {
    const dead = (await (await post("/sidecar-toggle", { dead: true })).json()) as Dict;
    expect(dead).toEqual({
      pointed_at: "http://127.0.0.1:9",
      dead: true,
      note: "compressor rebuilt — previously issued CCR hashes were forgotten",
    });
    expect(((await (await app.request("/sidecar")).json()) as Dict).pointed_dead).toBe(true);
    const body = (await (
      await post("/chat", { message: "Query the orders database" })
    ).json()) as Dict;
    expect(body.response).toBe(`${GROUND_TRUTH.orders.failed_count} orders failed.`);
    expect((body.headroom as Dict).last_call).toBeNull();
    const back = (await (await post("/sidecar-toggle", { dead: false })).json()) as Dict;
    expect(back.pointed_at).toBe(SIDECAR_BASE);
  });

  it("POST /forge: a never-issued hash is rejected (scenario 6)", async () => {
    const body = (await (await post("/forge", {})).json()) as Dict;
    expect(keys(body)).toEqual(["result"]);
    expect(String(body.result)).toContain("not issued");
  });

  it("validation answers 422 like FastAPI", async () => {
    expect((await post("/chat", {})).status).toBe(pyWeb.validation_status.chat_missing_message);
    expect((await post("/sidecar-toggle", {})).status).toBe(
      pyWeb.validation_status.toggle_missing_dead,
    );
  });
});

describe("web routes before the agent connects", () => {
  it("every route answers exactly like web.py with no agent", async () => {
    const cold = createApp({ agent: null, initError: null, sidecarDead: false });
    const req = (path: string, body?: unknown) =>
      cold.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
    expect(await (await req("/sidecar-toggle", { dead: true })).json()).toEqual(
      pyWeb.not_ready.sidecar_toggle,
    );
    expect(await (await req("/forge")).json()).toEqual(pyWeb.not_ready.forge);
    expect(keys(await (await req("/chat", { message: "hi" })).json())).toEqual(
      pyWeb.not_ready.chat,
    );
    expect(keys(await (await req("/chat-rag")).json())).toEqual(pyWeb.not_ready.chat_rag);
    const lines = (await (await req("/chat-stream", { message: "hi" })).text()).trim().split("\n");
    expect(lines.map((l) => JSON.parse(l))).toEqual(pyWeb.not_ready.chat_stream);
  });
});
