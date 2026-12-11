// Ported from playground/headroom-compression-incident-desk/web.py @ continuum 2.1.0.
//
// Incident Desk web UI + backend (the interactive glassbox) on :8920.
//   Terminal 0: sidecar   (cd extensions/headroom && HEADROOM_CCR_BACKEND=memory
//                          HEADROOM_OFFLINE=1 HF_HUB_OFFLINE=1 uv run headroom proxy --port 8787)
//   Terminal 1: pnpm server   (MCP tools on :8921)
//   Terminal 2: pnpm web      (web UI on :8920)
// Alongside the chat, the UI shows per turn what Headroom did: tokens before/after, % saved, the
// transforms applied, CCR hashes issued, and every continuum_headroom_retrieve the model made.
// Extra controls kill/restore the sidecar binding (fail-open, scenario 5) and fire a forged
// retrieve (scenario 6).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { zValidator } from "@hono/zod-validator";
import {
  getLogger,
  LEVELS,
  LogLevel,
  pyJsonDumps,
  settings,
  setupLogging,
} from "@shyftlabs/continuum-core";
import { getHeadroomCompressor } from "@shyftlabs/continuum-headroom";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import type { ValidationTargets } from "hono/types";
import { z } from "zod";
import { fastapiDetail } from "../../_shared/fastapi-422.ts";
import type { IncidentAgent } from "./agent.ts";
import { sidecarHealth } from "./config.ts";
import { formatRunbookResults } from "./data.ts";

/** The page, extracted verbatim from web.py's HTML_PAGE (scenario buttons already rendered). */
export const HTML_PAGE: string = readFileSync(
  fileURLToPath(new URL("../public/index.html", import.meta.url)),
  "utf8",
);

/** Mutable app state (Python's module globals `_agent`, `_init_error`, `_sidecar_dead`). */
export interface WebState {
  agent: IncidentAgent | null;
  initError: string | null;
  sidecarDead: boolean;
}

const ChatRequest = z.object({ message: z.string(), stream: z.boolean().default(false) });
const ForgeRequest = z.object({ hash: z.string().default("f".repeat(24)) });
const SidecarToggle = z.object({ dead: z.boolean() });

/** zod validation answering like FastAPI: 422 with a `detail` list. */
const valid = <T extends z.ZodTypeAny, K extends keyof ValidationTargets>(target: K, schema: T) =>
  zValidator(target, schema, (r, c) => {
    if (!r.success) return c.json({ detail: fastapiDetail(r.error.issues, target, r.data) }, 422);
  });

const ready = (s: WebState): s is WebState & { agent: IncidentAgent } =>
  s.agent?.initialized === true;

const notConnected = (s: WebState) => ({
  response: `Agent not connected. ${s.initError || "Start server.py first."}`,
  tools_called: [],
  retrieve_calls: [],
  headroom: {},
});

/** The Hono app over `state`. */
export function createApp(state: WebState): Hono {
  const app = new Hono();

  app.get("/", (c) => c.html(HTML_PAGE));

  app.get("/sidecar", async (c) =>
    c.json({ ...(await sidecarHealth()), pointed_dead: state.sidecarDead }),
  );

  app.post("/sidecar-toggle", valid("json", SidecarToggle), (c) => {
    if (!state.agent) return c.json({ error: "agent not ready" });
    const { dead } = c.req.valid("json");
    state.sidecarDead = dead;
    const base = state.agent.pointSidecar(dead ? "http://127.0.0.1:9" : null);
    return c.json({
      pointed_at: base,
      dead,
      note: "compressor rebuilt — previously issued CCR hashes were forgotten",
    });
  });

  app.post("/forge", valid("json", ForgeRequest), async (c) => {
    if (!state.agent) return c.json({ error: "agent not ready" });
    return c.json({ result: await state.agent.forgeRetrieve(c.req.valid("json").hash) });
  });

  app.post("/chat", valid("json", ChatRequest), async (c) => {
    if (!ready(state)) return c.json(notConnected(state));
    return c.json(await state.agent.chat(c.req.valid("json").message));
  });

  app.post("/chat-stream", valid("json", ChatRequest), (c) => {
    const { message } = c.req.valid("json");
    c.header("Content-Type", "application/x-ndjson");
    return stream(c, async (out) => {
      if (!ready(state)) {
        const done = { type: "done", ...notConnected(state), response: "Agent not connected." };
        await out.write(`${pyJsonDumps(done)}\n`);
        return;
      }
      for await (const ev of state.agent.chatStream(message))
        await out.write(`${pyJsonDumps(ev)}\n`);
    });
  });

  // Scenario 10: inject the runbook text through the NATIVE ragContext slot (a position-7 SYSTEM
  // message) instead of a tool result. Headroom protects system messages, so the glassbox shows it
  // passing through UNCOMPRESSED, unlike scenario 3 where the same bytes crush ~98%.
  app.post("/chat-rag", async (c) => {
    if (!ready(state)) return c.json(notConnected(state));
    const payload = formatRunbookResults("database connection pool exhaustion");
    return c.json(
      await state.agent.chatWithRagContext(
        "Using ONLY the provided context, which runbook covers database connection pool exhaustion? Give its ID.",
        payload,
      ),
    );
  });

  // Raw before/after message payloads from the last Headroom compression.
  // Use: curl localhost:8920/messages-dump | python -m json.tool
  app.get("/messages-dump", (c) => {
    // Disabled → don't construct the compressor just to read stats.
    if (!settings.headroomEnabled) return c.json({ enabled: false });
    const comp = getHeadroomCompressor();
    const stats = comp.lastStats;
    return c.json({
      messages_before: comp.lastMessagesBefore,
      messages_after: comp.lastMessagesAfter,
      stats: {
        tokens_before: stats ? stats.tokensBefore : null,
        tokens_after: stats ? stats.tokensAfter : null,
        transforms: stats ? [...stats.transformsApplied] : [],
      },
    });
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("./register.ts");
  const { serve } = await import("@hono/node-server");
  const { IncidentAgent } = await import("./agent.ts");
  setupLogging({ level: LogLevel.INFO });
  // Show Headroom request/response payloads in the terminal: the client logger AND the console
  // handler must allow DEBUG; every other logger inherits INFO from the `continuum` root.
  getLogger("continuum.llm.headroom.client").setLevel(LEVELS.DEBUG);
  for (const h of getLogger("continuum").handlers) h.setLevel(LEVELS.DEBUG);

  const state: WebState = { agent: new IncidentAgent(), initError: null, sidecarDead: false };
  try {
    await state.agent?.initialize();
    console.log("✓ Agent ready — %d tools loaded", state.agent?.tools.length);
  } catch (e) {
    state.initError = e instanceof Error ? e.message : String(e);
    console.log(
      "✗ Agent init failed: %s\nIs the MCP server running?  pnpm server",
      state.initError,
    );
  }
  const h = await sidecarHealth();
  if (!h.up)
    console.log("⚠️  Headroom sidecar DOWN — UI will demo fail-open. Restart: %s", h.restart);
  console.log("Incident Desk UI on http://localhost:8920");
  const server = serve({ fetch: createApp(state).fetch, port: 8920, hostname: "0.0.0.0" });
  process.once("SIGINT", () => {
    server.close();
    void Promise.race([
      state.agent?.initialized ? state.agent.close() : null,
      new Promise((r) => setTimeout(r, 1000)),
    ]).finally(() => process.exit(0));
  });
}
