// Ported from playground/data-label-clinic/web.py: the data-label clinic web UI and backend.
//
//   Terminal 1: pnpm server      (clinic MCP tools on :8911)
//   Terminal 2: pnpm pharmacy    (pharmacy MCP tools on :8912)
//   Terminal 3: pnpm web         (web UI on :8910)
//
// The UI is a glassbox: alongside the chat it shows, per turn, the run's data-label taint, which
// model answered (and whether the cloud model was denied), and every gate decision. The page is
// public/index.html, extracted verbatim from web.py's HTML_PAGE.
import "@shyftlabs/continuum-llm-openai/register";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { zValidator } from "@hono/zod-validator";
import { getLogger, logOpts, pyJsonDumps, pyStr, setupLogging } from "@shyftlabs/continuum-core";
import { PROVENANCE_LABELS_KEY, REVIEWED_KEY } from "@shyftlabs/continuum-memory";
import { redactForTelemetry } from "@shyftlabs/continuum-observability";
import { bindPrincipal } from "@shyftlabs/continuum-session";
import { MCPServerUnreviewedError } from "@shyftlabs/continuum-tools";
import { type Context, Hono } from "hono";
import { stream } from "hono/streaming";
import { z } from "zod";
import { type ChatResult, ClinicAgent } from "./agent.ts";
import { answerQueued, pendingApprovals, queuedApprovals, submitDecision } from "./approval-ui.ts";
import { defaultConfig, PHI, systemOneStatus } from "./config.ts";

const logger = getLogger("continuum.playground.data_label_clinic.web");

/** The live agent and why it failed to start (Python's module globals `_agent` and `_init_error`). */
export const state: {
  agent: Pick<
    ClinicAgent,
    | "chat"
    | "chatStream"
    | "policyStore"
    | "memoryClient"
    | "attemptMemoryWrite"
    | "tools"
    | "_initialized"
  > | null;
  initError: string | null;
} = { agent: null, initError: null };

const UNAVAILABLE = "Start both MCP servers: pnpm server and pnpm pharmacy";

// --- request models (FastAPI/pydantic, same fields and defaults) ------------------------------ //
export const ChatRequest = z.object({
  message: z.string(),
  user_id: z.string().default("u1"),
  conversation_id: z.string().default("c1"),
  // Output scanner: ON = sanitized, per-turn; OFF = live token deltas, unredacted.
  scanner_on: z.boolean().default(true),
  // System One tool approval for this turn; offered only when SYSTEM_ONE_BACKEND names a backend.
  system_one: z.boolean().default(false),
});
export type ChatRequest = z.infer<typeof ChatRequest>;
const MemWriteRequest = z.object({
  text: z.string().default("Patient P-123 summary: Type 2 diabetes."),
  labels: z.array(z.string()).default([PHI]),
  user_id: z.string().default("u1"),
});
const ApprovalAnswerRequest = z.object({
  key: z.string(),
  approved: z.boolean(),
  reviewer: z.string().default("ui"),
});
const ApprovalDecideRequest = z.object({
  request_id: z.string(),
  approved: z.boolean(),
  reviewer: z.string().default("ui"),
});
const MemDeleteRequest = z.object({ memory_id: z.string() });
const MemApproveRequest = z.object({ memory_id: z.string(), user_id: z.string().default("u1") });
const MemClearRequest = z.object({ user_id: z.string().default("u1") });

/** A JSON body validator answering like FastAPI: 422 with the issues under `detail`. */
const body = <T extends z.ZodTypeAny>(schema: T) =>
  zValidator("json", schema, (result, c) => {
    if (!result.success) {
      const detail = result.error.issues.map((i) => ({
        type: i.code,
        loc: ["body", ...i.path],
        msg: i.message,
      }));
      return c.json({ detail }, 422);
    }
  });

const emptyTurn = (response: string): ChatResult => ({
  response,
  taint: [],
  model_used: null,
  gate_events: [],
  tools_called: [],
});

/** Turned on with no usable backend: say what to set, run nothing. */
export function systemOneRefusal(req: ChatRequest): ChatResult | null {
  if (!req.system_one) return null;
  const st = systemOneStatus();
  if (st.ready) return null;
  const why = !st.configured
    ? "set SYSTEM_ONE_BACKEND in .env (e.g. SYSTEM_ONE_BACKEND=openrouter:typesafe/jev-1.13 with OPENROUTER_API_KEY)"
    : `${st.backend} cannot be used: ${(st.problem ?? "").replace(/\.+$/, "")}`;
  return emptyTurn(
    `System One approval needs a working backend: ${why}. Restart after fixing .env, or turn the toggle off.`,
  );
}

/** Python `html.escape(s)` (quote=True). */
const htmlEscape = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");

/** The header checkbox: enabled only when .env names a backend that can be built. */
export function systemOneToggle(): string {
  const st = systemOneStatus();
  let title: string;
  let label: string;
  let disabled: string;
  if (st.ready) {
    title = `Tool approval by System One (${st.backend}) first: a call it scores below P(risky) 0.1 is auto-approved; a labelled (e.g. PHI) run, or anything riskier, goes to a person. Off = CLINIC_APPROVAL as before.`;
    [label, disabled] = [`System One approval (${String(st.backend).split("/").pop()})`, ""];
  } else if (!st.configured) {
    [title, label, disabled] = [String(st.problem), "System One approval", " disabled"];
  } else {
    title = `${st.backend} cannot be used: ${st.problem} Then restart.`;
    [label, disabled] = ["System One approval (not ready)", " disabled"];
  }
  return `<label id="s1-label" title="${htmlEscape(title)}"><input type="checkbox" id="s1-toggle"${disabled}> ${htmlEscape(label)}</label>`;
}

export const HTML_PAGE: string = readFileSync(
  new URL("../public/index.html", import.meta.url),
  "utf8",
);

/** The page with the System One toggle rendered in. */
export const index = (): string => HTML_PAGE.replaceAll("__S1_TOGGLE__", systemOneToggle());

const ready = () => state.agent?._initialized === true;
const unavailable = () => emptyTurn(`Agent unavailable. ${state.initError || UNAVAILABLE}`);
const failure = (e: unknown): ChatResult => ({
  ...emptyTurn(`${e instanceof Error ? e.name : typeof e}: ${pyStr(e)}`),
  failed: true,
});
const sse = (payload: unknown) => `data: ${pyJsonDumps(payload)}\n\n`;

/** POST /chat. `user_id` is browser-supplied: binding it is only defensible in a one-user demo. */
export async function chat(req: ChatRequest): Promise<ChatResult> {
  const refusal = systemOneRefusal(req);
  if (refusal) return refusal;
  const agent = state.agent;
  if (agent === null || !ready()) return unavailable();
  try {
    return await bindPrincipal(req.user_id, () =>
      agent.chat(req.message, req.user_id, req.conversation_id, req.scanner_on, req.system_one),
    );
  } catch (e) {
    // Answer in the shape the UI parses, with `failed` so the panels say "unavailable".
    logger.exception("chat failed", logOpts({ excInfo: e }));
    return failure(e);
  }
}

/** Python's FastAPI bool query parsing. */
function queryBool(raw: string | undefined, fallback: boolean): boolean | null {
  if (raw === undefined) return fallback;
  const v = raw.toLowerCase();
  if (["1", "true", "t", "yes", "y", "on"].includes(v)) return true;
  if (["0", "false", "f", "no", "n", "off"].includes(v)) return false;
  return null;
}

async function memoryCall(fn: () => Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: pyStr(e) };
  }
}

export const app: Hono = new Hono();

app.get("/", (c) => c.html(index()));
app.post("/chat", body(ChatRequest), async (c) => c.json(await chat(c.req.valid("json"))));

app.post("/chat/stream", body(ChatRequest), (c: Context) => {
  const req = (c.req as unknown as { valid(t: "json"): ChatRequest }).valid("json");
  c.header("content-type", "text/event-stream; charset=utf-8");
  return stream(c, async (out) => {
    const refusal = systemOneRefusal(req);
    const agent = state.agent;
    if (refusal || agent === null || !ready()) {
      await out.write(sse({ type: "done", ...(refusal ?? unavailable()) }));
      return;
    }
    try {
      // The binding lives around the consumption: each pull of the run must see the principal.
      await bindPrincipal(req.user_id, async () => {
        const events = agent.chatStream(
          req.message,
          req.user_id,
          req.conversation_id,
          req.scanner_on,
          req.system_one,
        );
        for await (const ev of events) await out.write(sse(ev));
      });
    } catch (e) {
      // A throw mid-stream would sever the connection; emit a `done` so it reaches the bubble.
      logger.exception("chat_stream failed", logOpts({ excInfo: e }));
      await out.write(sse({ type: "done", ...failure(e) }));
    }
  });
});

app.get("/policies", (c) =>
  c.json({
    policies: state.agent
      ? state.agent.policyStore.listPolicies().map((p) => ({
          name: p.name,
          subjects: p.subjects,
          resources: p.resources,
          effect: p.effect,
        }))
      : [],
  }),
);

app.get("/telemetry/inspect", (c) => {
  const tainted = queryBool(c.req.query("tainted"), true);
  if (tainted === null) return c.json({ detail: [{ loc: ["query", "tainted"] }] }, 422);
  if (!state.agent) return c.json({ error: "agent not ready" });
  const sample = {
    patient: "Jane Doe",
    diagnosis: "Type 2 diabetes",
    prompt_tokens: 412,
    total_tokens: 530,
  };
  // maskSecrets: false mirrors how span payloads are redacted: prompt_tokens survives.
  const redacted = redactForTelemetry(sample, {
    policyStore: state.agent.policyStore,
    subject: defaultConfig.agentName,
    labels: new Set(tainted ? [PHI] : []),
    maskSecrets: false,
  });
  return c.json({ tainted, raw: sample, sent_to_telemetry: redacted });
});

app.post("/memory/write", body(MemWriteRequest), async (c) => {
  const req = c.req.valid("json");
  const agent = state.agent;
  if (!agent) return c.json({ ok: false, reason: "agent not ready" });
  return c.json(
    await bindPrincipal(req.user_id, () =>
      agent.attemptMemoryWrite(req.text, req.labels, req.user_id),
    ),
  );
});

const memoryClient = () => state.agent?.memoryClient() ?? null;

app.get("/memory/list", async (c) => {
  const client = memoryClient();
  if (client === null) {
    return c.json({ ok: false, skipped: true, reason: "memory not enabled", memories: [] });
  }
  try {
    const entries = await client.getAll({ userId: c.req.query("user_id") ?? "u1" });
    // `labels` is the row's provenance; `reviewed` replaces it once a person has cleared it.
    return c.json({
      ok: true,
      memories: entries.map((e) => ({
        id: e.id,
        text: e.memory,
        labels: e.metadata?.[PROVENANCE_LABELS_KEY] ?? null,
        reviewed: e.metadata?.[REVIEWED_KEY] ?? null,
      })),
    });
  } catch (e) {
    return c.json({ ok: false, error: pyStr(e), memories: [] });
  }
});

app.post("/memory/delete", body(MemDeleteRequest), async (c) => {
  const client = memoryClient();
  if (client === null) return c.json({ ok: false, reason: "memory not enabled" });
  return c.json(await memoryCall(() => client.delete(c.req.valid("json").memory_id)));
});

app.get("/approval/pending", (c) => c.json({ pending: pendingApprovals() }));
app.get("/approval/queued", (c) => c.json({ queued: queuedApprovals() }));
app.post("/approval/answer", body(ApprovalAnswerRequest), (c) => {
  const req = c.req.valid("json");
  return c.json({ ok: answerQueued(req.key, req.approved, req.reviewer) });
});
app.post("/approval/decide", body(ApprovalDecideRequest), (c) => {
  const req = c.req.valid("json");
  return c.json({ ok: submitDecision(req.request_id, req.approved, req.reviewer) });
});

/** Human review: clear a row's provenance label and record who cleared it (recorded, not erased). */
app.post("/memory/approve", body(MemApproveRequest), async (c) => {
  const client = memoryClient();
  if (client === null) return c.json({ ok: false, skipped: true, reason: "memory not enabled" });
  const req = c.req.valid("json");
  // Reported, not thrown: a 500 would leave the reviewer unsure whether it was recorded.
  return c.json(
    await memoryCall(() => client.markReviewed(req.memory_id, { reviewer: req.user_id })),
  );
});

app.post("/memory/clear", body(MemClearRequest), async (c) => {
  const client = memoryClient();
  if (client === null) return c.json({ ok: false, reason: "memory not enabled" });
  return c.json(await memoryCall(() => client.deleteAll({ userId: c.req.valid("json").user_id })));
});

/** GET /status. */
export const status = () => ({
  ready: ready(),
  error: state.initError,
  tools: (state.agent?.tools ?? []).map((t) => t.function.name),
  cloud_model: defaultConfig.cloudModel,
  onprem_model: defaultConfig.onpremModel,
  system_one: systemOneStatus(),
});
app.get("/status", (c) => c.json(status()));

/** Python's lifespan startup: build and initialise the agent, keeping the reason if it fails. */
export async function startup(): Promise<void> {
  const agent = new ClinicAgent(defaultConfig);
  state.agent = agent;
  try {
    await agent.initialize();
    console.log(`✓ Agent ready — ${agent.tools.length} tools loaded`);
  } catch (e) {
    if (e instanceof MCPServerUnreviewedError) {
      // The server is up and answering; e.message already says what to run.
      state.initError = e.message;
      console.log(`✗ Agent init failed: ${e.message}`);
    } else {
      state.initError = pyStr(e);
      console.log(`✗ Agent init failed: ${pyStr(e)}`);
      console.log("Are BOTH MCP servers running?  pnpm server  /  pnpm pharmacy");
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("../../_shared/providers.ts");
  setupLogging({ level: "INFO" });
  await startup();
  const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: 8910 });
  console.log("Data-label clinic web UI:  http://localhost:8910");
  const stop = async () => {
    server.close();
    const agent = state.agent as ClinicAgent | null;
    if (agent?._initialized) await agent.close().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
