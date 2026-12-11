// TS-only: the Python temporal-leadflow app has no tests. Runs the campaign workflow end to end on
// the @temporalio/testing time-skipping server, with the LLM mocked through the container: the
// web app starts the real worker, then a scripted session (the one fixtures/generate_python.py
// drove through the Python app) takes one campaign down the approve path and one down the reject
// path. Every response's key structure must equal the Python app's.
import { readFileSync } from "node:fs";
import { ContainerConfig, getContainer, resetContainer } from "@shyftlabs/continuum-runtime";
import { TemporalClient, type WorkflowResult } from "@shyftlabs/continuum-temporal";
import { fakeToolCall } from "@shyftlabs/continuum-test-utils";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { DefaultLogger, Runtime } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { app, shutdown, startup } from "../src/app.ts";
import { LeadFlowConfig } from "../src/config.ts";

type Dict = Record<string, unknown>;
interface RouteStep {
  step: string;
  method: string;
  path: string;
  status: number;
  shape: unknown;
}

const py = JSON.parse(readFileSync(new URL("./fixtures/python.json", import.meta.url), "utf8")) as {
  routes: RouteStep[];
};

/** Key structure of a JSON value, as the generator's `shape()` writes it. */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) return v.length ? [shape(v[0])] : [];
  if (v === null) return "NoneType";
  if (typeof v === "object")
    return Object.fromEntries(
      Object.keys(v as Dict)
        .sort()
        .map((k) => [k, shape((v as Dict)[k])]),
    );
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  return typeof v === "boolean" ? "bool" : "str";
}

const SCORED = JSON.stringify({
  niche: "dentists",
  location: "Austin",
  total: 0,
  leads: [{ rank: 1, name: "Bright Smile", score: 7.6, sources: ["web-agent"] }],
});

const reply = (content: string | null, toolCalls: unknown[] | null = null) => ({
  content,
  tool_calls: toolCalls,
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  model: "gpt-4o-mini",
});

/** Scrapers list leads, scoring returns JSON, the voice agent calls one lead and summarises it. */
const llm = {
  isEnabled: true,
  chatStream: async () => {
    throw new Error("not used");
  },
  chat: async (messages: { role: string; content?: unknown }[]) => {
    const system = String(messages[0]?.content ?? "");
    if (system.startsWith("You are a lead scoring")) return reply(SCORED);
    if (!system.startsWith("You are a voice outreach")) return reply("[LEADS] ok");
    const tool = messages.find((m) => m.role === "tool");
    if (tool) return reply(`Summary: ${String(tool.content)}`);
    const args = { name: "Bright Smile", phone: "555-0100", goal: "book a 15-minute demo call" };
    return reply(null, [fakeToolCall("twilio-mcp__call_lead", args)]);
  },
};

let env: TestWorkflowEnvironment;

beforeAll(async () => {
  try {
    Runtime.install({ logger: new DefaultLogger("WARN") });
  } catch {
    // Already installed in this process.
  }
  env = await TestWorkflowEnvironment.createTimeSkipping();
  resetContainer();
  const container = getContainer(
    new ContainerConfig({ enableMemory: false, enableSession: false, enableLangfuse: false }),
  );
  container.setLlmClient(llm as unknown as Parameters<typeof container.setLlmClient>[0]);
}, 180_000);

afterAll(async () => {
  await shutdown();
  await env?.teardown();
  resetContainer();
});

describe("LeadFlow web app on Temporal", () => {
  it("drives approve and reject campaigns with the Python app's routes and keys", async () => {
    const log: RouteStep[] = [];
    const call = async (step: string, method: string, path: string, body?: unknown) => {
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers = { "content-type": "application/json" };
      }
      const r = await app.request(path, init);
      const data = (await r.json()) as Dict;
      log.push({
        step,
        method,
        path: path.split("/")[1] ?? "",
        status: r.status,
        shape: shape(data),
      });
      return data;
    };
    const wait = async (id: string, want: string[]) => {
      for (let i = 0; i < 600; i++) {
        const r = (await (await app.request(`/campaign/${id}/status`)).json()) as Dict;
        if (want.includes(String(r.status))) return;
        await new Promise((res) => setTimeout(res, 100));
      }
      throw new Error(`timed out waiting for ${want}`);
    };

    // vitest restoreMocks resets spies per test, so they and the app start here.
    // shortcut: TemporalClient.connect() goes through @shyftlabs/continuum-connectors, whose workspace devDep
    // @temporalio/client 1.26.0 loads a second @temporalio/proto next to the worker's 1.27.0 and
    // protobufjs rejects the duplicate ('ActivityHeartbeat'). Hand the client the test server's
    // instead, as packages/temporal's own worker test does; drop this once connectors is on 1.27.
    vi.spyOn(TemporalClient.prototype, "connect").mockResolvedValue();
    vi.spyOn(TemporalClient.prototype, "rawClient", "get").mockReturnValue(env.client);
    await startup(new LeadFlowConfig({ temporalHost: env.address }));
    const results: Record<string, WorkflowResult> = {};
    expect(await (await app.request("/health")).json()).toEqual({ ok: true, temporal: true });
    await call("health", "GET", "/health");
    await call("campaigns_empty", "GET", "/campaigns");
    await call("status_unknown", "GET", "/campaign/lf-missing/status");
    await call("start_invalid", "POST", "/campaign", { niche: "x" });
    const body = { niche: "dentists", location: "Austin", model: "gpt-4o-mini" };
    for (const path of ["approve", "reject"] as const) {
      const id = String((await call("start", "POST", "/campaign", body)).campaign_id);
      await wait(id, ["waiting_for_approval"]);
      await call("status_waiting", "GET", `/campaign/${id}/status`);
      await call(`${path}_unauthorized`, "POST", `/campaign/${id}/${path}`, {
        decided_by: "mallory",
        reason: "x",
      });
      await wait(id, ["waiting_for_approval"]);
      await new Promise((res) => setTimeout(res, 500));
      await call("status_blocked", "GET", `/campaign/${id}/status`);
      await call(path, "POST", `/campaign/${id}/${path}`, {});
      await wait(id, ["completed", "rejected"]);
      await call(`status_${path}d`.replace("rejectd", "rejected"), "GET", `/campaign/${id}/status`);
      await call("no_pending", "POST", `/campaign/${id}/${path}`, {});
      results[path] = (await env.client.workflow.getHandle(id).result()) as WorkflowResult;
    }
    await call("campaigns", "GET", "/campaigns");

    expect(log).toEqual(py.routes);

    const approved = results.approve as WorkflowResult;
    expect(approved.status).toBe("completed");
    expect(approved.content).toContain("[CALL LOG] Calling Bright Smile at 555-0100");
    // The scoring step's structured output went through RankedLeadList (score 7.6 rounds to 8).
    const scored = approved.step_results[3]?.structured_output as { leads: { score: number }[] };
    expect(scored.leads[0]?.score).toBe(8);
    expect(approved.approval_decisions[0]?.decided_by).toBe("user");

    const rejected = results.reject as WorkflowResult;
    expect(rejected.status).toBe("rejected");
    expect(rejected.step_results.some((r) => r.agents_used.includes("voice-agent"))).toBe(false);
  }, 240_000);
});
