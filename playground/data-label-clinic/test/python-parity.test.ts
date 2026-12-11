// TS-only: the clinic against golden data from the real Python app (test/fixtures/python.json,
// written by gen_fixtures.py): the MCP servers' tools/list and tool results byte-for-byte, the
// policy decisions over a generated grid, every web route's response, the rendered page, and the
// chat/chat_stream glassbox output for generated scenarios (stubbed runs, real glassbox logic).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { AgentEvent, EventType, MemoryReviewRequiredError } from "@shyftlabs/continuum-agent";
import { getLogger, ModelAccessDeniedError } from "@shyftlabs/continuum-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClinicAgent } from "../src/agent.ts";
import { buildPolicyStore, ClinicConfig, defaultConfig } from "../src/config.ts";
import { app, index, state } from "../src/web.ts";
import { load, pageSource } from "./helpers.ts";

type Dict = Record<string, unknown>;
const golden = JSON.parse(
  readFileSync(new URL("fixtures/python.json", import.meta.url), "utf8"),
) as {
  mcp: Record<string, Record<string, { server_name: string; tools: Dict[]; calls: Dict[] }>>;
  policy: { checks: Dict[] };
  web: { page_template_sha256: string; index_no_backend: string; routes: Dict[] };
  chat: Array<{ scenario: Scenario; out: Dict }>;
  stream: Array<{ scenario: Scenario; events: Dict[] }>;
};

interface Run {
  messages: Dict[];
  content: string | null;
  data_labels: string[];
  s1_lines: string[];
}
interface Scenario {
  message: string;
  user_id: string;
  conversation_id: string;
  scanner_on: boolean;
  system_one_on: boolean;
  memory_enabled: boolean;
  cloud_raise: "model_denied" | "review_required" | null;
  policy_name: string | null;
  memory_ids: string[];
  review_labels: string[];
  runs: Record<string, Run>;
  stream?: Record<string, Array<{ type: keyof typeof EventType; data: Dict }>>;
  raise_after?: number;
}

/** The Python app's command hints, in their TS form (the only intended text difference). */
const tsText = (v: unknown): unknown =>
  JSON.parse(
    JSON.stringify(v)
      .replaceAll("python server.py", "pnpm server")
      .replaceAll("python pharmacy_server.py", "pnpm pharmacy"),
  );

async function connect(server: Server): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "parity", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const MCP_CASES = [
  ["clinic", "clean", {}],
  ["clinic", "poisoned", { CLINIC_POISON: "1" }],
  ["clinic", "web_poisoned", { WEB_POISON: "1" }],
  ["pharmacy", "clean", {}],
  ["pharmacy", "poisoned", { PHARMACY_POISON: "1" }],
] as const;

describe("MCP servers match the Python FastMCP servers", () => {
  it.each(MCP_CASES)("%s (%s): tools/list and tool results", async (name, mode, env) => {
    const want = golden.mcp[name]?.[mode];
    const { server, pharmacy } = await load(["server", "pharmacy"], env);
    const mcp = name === "clinic" ? server.createClinicServer() : pharmacy.createPharmacyServer();
    const client = await connect(mcp);
    try {
      expect(client.getServerVersion()?.name).toBe(want?.server_name);
      expect((await client.listTools()).tools).toEqual(want?.tools);
      for (const call of want?.calls ?? []) {
        const got = await client.callTool({
          name: call.tool as string,
          arguments: call.args as Dict,
        });
        expect({ content: got.content, isError: got.isError }, JSON.stringify(call.args)).toEqual(
          call.result,
        );
      }
    } finally {
      await client.close();
    }
  });
});

describe("PolicyStore decisions match Python over a generated grid", () => {
  it("every (subjects, resource) check", () => {
    const store = buildPolicyStore();
    for (const c of golden.policy.checks) {
      const d = store.check(c.subjects as string[], c.resource as string);
      expect(
        {
          allowed: d.allowed,
          policy_name: d.policyName,
          reason: d.reason,
          denial_message: d.denialMessage,
        },
        `${c.subjects} ${c.resource}`,
      ).toEqual({
        allowed: c.allowed,
        policy_name: c.policy_name,
        reason: c.reason,
        denial_message: c.denial_message,
      });
    }
  });
});

describe("web routes match the Python FastAPI app", () => {
  afterAll(() => {
    state.agent = null;
    state.initError = null;
  });

  it("public/index.html is web.HTML_PAGE verbatim", () => {
    const sha = createHash("sha256").update(pageSource()).digest("hex");
    expect(sha).toBe(golden.web.page_template_sha256);
  });

  it("GET / renders the same page (no System One backend)", () => {
    expect(index()).toBe(golden.web.index_no_backend);
  });

  it.each(golden.web.routes.map((g) => [g.agent, g.calls] as const))(
    "agent=%s: every route, method, status and body",
    async (agent, calls) => {
      state.agent = agent === "none" ? null : (new ClinicAgent(defaultConfig) as never);
      state.initError = null;
      for (const call of calls as Dict[]) {
        const res = await app.request(call.path as string, {
          method: call.method as string,
          ...(call.body !== null
            ? { body: JSON.stringify(call.body), headers: { "content-type": "application/json" } }
            : {}),
        });
        const label = `${call.method} ${call.path}`;
        expect(res.status, label).toBe(call.status);
        if (call.json !== null) expect(await res.json(), label).toEqual(tsText(call.json));
        else expect(await res.text(), label).toBe(tsText(call.text));
        // The generator set _init_error = "boom" after the group's first /status.
        if (call.path === "/status" && state.initError === null) state.initError = "boom";
      }
    },
  );
});

/** A ClinicAgent whose runs are scripted by `sc` (the same stubs gen_fixtures.py installs). */
function stubAgent(sc: Scenario): ClinicAgent {
  const clinic = new ClinicAgent(new ClinicConfig());
  clinic._initialized = true;
  clinic._container = null;
  clinic._agent = {
    model: "gpt-4o",
    config: { outputScanners: [], toolApproval: new Set(), approvalHandler: null },
  } as never;
  clinic._systemOneHandler = "s1-handler";
  clinic.memoryClient = () => (sc.memory_enabled ? ({} as never) : null);
  const s1 = getLogger("continuum.agent.system_one_approval");
  const denial = () =>
    sc.cloud_raise === "model_denied"
      ? new ModelAccessDeniedError({ model: "gpt-4o", policyName: sc.policy_name })
      : new MemoryReviewRequiredError({ memoryIds: sc.memory_ids, labels: sc.review_labels });
  clinic._runOnce = async (_message, model) => {
    if (model === "gpt-4o" && sc.cloud_raise) throw denial();
    const run = sc.runs[model] as Run;
    for (const line of run.s1_lines) s1.info(line);
    return [
      { messages: run.messages, content: run.content } as never,
      { dataLabels: new Set(run.data_labels) } as never,
    ];
  };
  clinic._runner = {
    runStream: () =>
      (async function* () {
        const model = clinic._agent.model;
        for (const line of (sc.runs[model] as Run).s1_lines) s1.info(line);
        const events = sc.stream?.[model] ?? [];
        for (const [i, ev] of events.entries()) {
          if (model === "gpt-4o" && sc.cloud_raise && i === sc.raise_after) throw denial();
          yield new AgentEvent({
            type: EventType[ev.type],
            agentName: "a",
            runId: "r",
            data: ev.data,
          });
        }
        if (model === "gpt-4o" && sc.cloud_raise) throw denial();
      })(),
  } as never;
  return clinic;
}

describe("chat() and chat_stream() glassbox output matches Python", () => {
  const s1 = getLogger("continuum.agent.system_one_approval");
  let level = 0;
  beforeAll(() => {
    // web.py runs setup_logging(INFO); the System One capture needs INFO records.
    level = s1.level;
    s1.setLevel("INFO");
  });
  afterAll(() => s1.setLevel(level));

  it.each(golden.chat.map((c, i) => [i, c] as const))(
    "chat scenario %i",
    async (_i, { scenario, out }) => {
      const sc = scenario;
      const got = await stubAgent(sc).chat(
        sc.message,
        sc.user_id,
        sc.conversation_id,
        sc.scanner_on,
        sc.system_one_on,
      );
      expect(got).toEqual(out);
    },
  );

  it.each(golden.stream.map((c, i) => [i, c] as const))(
    "stream scenario %i",
    async (_i, { scenario, events }) => {
      const sc = scenario;
      const got = [];
      for await (const ev of stubAgent(sc).chatStream(
        sc.message,
        sc.user_id,
        sc.conversation_id,
        sc.scanner_on,
        sc.system_one_on,
      )) {
        got.push(ev);
      }
      expect(got).toEqual(events);
    },
  );
});
