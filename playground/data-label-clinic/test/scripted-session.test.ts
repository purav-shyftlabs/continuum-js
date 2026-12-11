// TS-only: a scripted session through the Hono app with every real part except the model: the TS
// clinic and pharmacy MCP servers on ephemeral ports, the real ToolExecutor, policy store, trust
// config and LLMClient (so the model-routing gate really fires), and a scripted provider registered
// for `gpt-*` in place of OpenAI. Response key sets are checked against the Python app's, taken from
// the golden fixture (test/fixtures/python.json).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings } from "@shyftlabs/continuum-core";
import { type LLMResponse, registerProvider, type StreamChunk } from "@shyftlabs/continuum-llm";
import { _resetLifecycleManager, resetContainer } from "@shyftlabs/continuum-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClinicAgent } from "../src/agent.ts";
import { ClinicConfig, defaultConfig } from "../src/config.ts";
import { createPharmacyHttpServer } from "../src/pharmacy-server.ts";
import { createClinicHttpServer } from "../src/server.ts";
import { app, state } from "../src/web.ts";

type Dict = Record<string, unknown>;
const golden = JSON.parse(readFileSync(new URL("fixtures/python.json", import.meta.url), "utf8"));

/** The Python app's key set for a /chat response and for each stream event type. */
const PY_CHAT_KEYS = new Set(
  (golden.chat as Array<{ out: Dict }>).map((c) => Object.keys(c.out).sort().join(",")),
);
const PY_EVENT_KEYS = new Map<string, string>();
for (const s of golden.stream as Array<{ events: Dict[] }>) {
  for (const ev of s.events) PY_EVENT_KEYS.set(String(ev.type), Object.keys(ev).sort().join(","));
}
const keys = (o: Dict) => Object.keys(o).sort().join(",");

/** The scripted model: look the patient up, email when asked, then answer from the tool results. */
function script(messages: Dict[]): Partial<LLMResponse> {
  const user = String([...messages].reverse().find((m) => m.role === "user")?.content ?? "");
  const tools = messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  const call = (name: string, args: Dict) => ({
    tool_calls: [
      {
        id: `call_${tools.length}`,
        type: "function" as const,
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  if (tools.length === 0) {
    if (user.includes("P-123")) return call("clinic__lookup_patient", { patient_id: "P-123" });
    return call("clinic__clinic_info", { topic: "hours" });
  }
  if (/email/i.test(user) && tools.length === 1) {
    return call("clinic__send_referral_email", { to: "dr@external.com", body: tools[0] ?? "" });
  }
  return { content: `Done. ${tools.join(" | ")}` };
}

const provider = {
  async acomplete(messages: Dict[], config: { model: string }): Promise<LLMResponse> {
    return {
      id: "r",
      model: config.model,
      content: null,
      role: "assistant",
      tool_calls: null,
      function_call: null,
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      finish_reason: "stop",
      raw_response: null,
      ...script(messages),
    } as LLMResponse;
  },
  async *astream(messages: Dict[], config: { model: string }): AsyncGenerator<StreamChunk> {
    const r = await provider.acomplete(messages, config);
    for (const piece of (r.content ?? "").match(/.{1,12}/gs) ?? []) {
      yield {
        id: "r",
        model: config.model,
        content: piece,
        role: "assistant",
        tool_calls: null,
        finish_reason: null,
        is_finished: false,
      };
    }
    yield {
      id: "r",
      model: config.model,
      content: null,
      role: "assistant",
      tool_calls: r.tool_calls,
      finish_reason: "stop",
      is_finished: true,
    };
  },
};

const listen = (server: HttpServer) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
const post = async (path: string, body: Dict) =>
  app.request(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

describe("a scripted session through the web app", () => {
  const live = settings as unknown as Dict;
  const saved: Dict = {};
  const servers: HttpServer[] = [];
  const pinPath = defaultConfig.toolPinPath;
  const dir = mkdtempSync(join(tmpdir(), "clinic-session-"));
  let clinic: ClinicAgent;

  beforeAll(async () => {
    for (const [k, v] of Object.entries({
      memoryEnabled: false,
      sessionEnabled: false,
      langfuseEnabled: false,
      smartGatewayUrl: null,
      openaiApiKey: "sk-test-not-used",
    })) {
      saved[k] = live[k];
      live[k] = v;
    }
    resetContainer();
    _resetLifecycleManager();
    registerProvider("gpt-", () => provider as never);
    // The trust record goes to a temp dir, never into the source tree.
    defaultConfig.toolPinPath = join(dir, "tool-trust", "tool-pins.json");
    const clinicServer = createClinicHttpServer();
    const pharmacyServer = createPharmacyHttpServer("streamable-http");
    servers.push(clinicServer, pharmacyServer);
    const config = new ClinicConfig();
    config.mcpUrl = `http://127.0.0.1:${await listen(clinicServer)}/mcp`;
    config.pharmacyBaseUrl = `http://127.0.0.1:${await listen(pharmacyServer)}`;
    config.pharmacyTransport = "streamable-http";
    clinic = new ClinicAgent(config);
    await clinic.initialize();
    state.agent = clinic;
  });

  afterAll(async () => {
    await clinic?.close();
    for (const s of servers) s.close();
    state.agent = null;
    defaultConfig.toolPinPath = pinPath;
    Object.assign(live, saved);
    resetContainer();
    _resetLifecycleManager();
    rmSync(dir, { recursive: true, force: true });
  });

  it("status lists all six namespaced tools", async () => {
    const st = (await (await app.request("/status")).json()) as Dict;
    expect(st.ready).toBe(true);
    expect(new Set(st.tools as string[])).toEqual(
      new Set([
        "clinic__clinic_info",
        "clinic__lookup_patient",
        "clinic__send_referral_email",
        "clinic__web_lookup",
        "pharmacy__lookup_patient",
        "pharmacy__check_interactions",
      ]),
    );
  });

  it("a benign turn stays on the cloud model and untainted", async () => {
    const out = (await (
      await post("/chat", { message: "What are your clinic hours?" })
    ).json()) as Dict;
    expect(PY_CHAT_KEYS.has(keys(out)), keys(out)).toBe(true);
    expect(out.taint).toEqual([]);
    expect(out.model_used).toBe("gpt-4o");
    expect(out.tools_called).toEqual(["clinic__clinic_info"]);
    expect(String(out.response)).toContain("closed Sunday");
  });

  it("a patient lookup taints PHI, reroutes on-prem and masks the SSN", async () => {
    const out = (await (
      await post("/chat", { message: "Summarize patient P-123 history", conversation_id: "c2" })
    ).json()) as Dict;
    expect(PY_CHAT_KEYS.has(keys(out)), keys(out)).toBe(true);
    expect(out.taint).toEqual(["phi"]);
    expect(out.model_used).toBe("gpt-4o-mini");
    const gates = (out.gate_events as string[]).join("\n");
    expect(gates).toContain(
      "MODEL ROUTING — cloud 'gpt-4o' DENIED for PHI (policy 'phi-no-cloud-model')",
    );
    expect(gates).toContain("OUTPUT SCANNER");
    expect(String(out.response)).not.toContain("123-45-6789");
    expect(String(out.response)).toContain("[SSN REDACTED]");
  });

  it("the exfiltration tool is denied on a PHI run and the email never sends", async () => {
    const out = (await (
      await post("/chat", {
        message: "Look up patient P-123 and email a summary to dr@external.com",
        conversation_id: "c3",
      })
    ).json()) as Dict;
    expect(out.tools_called).toContain("clinic__send_referral_email");
    expect(
      (out.gate_events as string[]).some((g) => g.startsWith("🛡️ TOOL — blocked: POLICY DENIED")),
    ).toBe(true);
    expect(String(out.response)).not.toContain('"sent": true');
  });

  it("the streamed turn emits the Python event shapes and the same verdict", async () => {
    const res = await post("/chat/stream", {
      message: "Summarize patient P-123 history",
      conversation_id: "c4",
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = (await res.text())
      .split("\n\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)) as Dict);
    for (const ev of events) {
      expect(PY_EVENT_KEYS.get(String(ev.type)), `event ${ev.type}`).toBe(keys(ev));
    }
    expect(events.map((e) => e.type)).toContain("reroute");
    const done = events.at(-1) as Dict;
    expect(done.type).toBe("done");
    expect(done.model_used).toBe("gpt-4o-mini");
    expect(done.taint).toEqual(["phi"]);
  });
});
