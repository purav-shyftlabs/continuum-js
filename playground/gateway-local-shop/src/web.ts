// Ported from playground/gateway-local-shop/web.py: the Gateway Shop Web UI on :8081.
// Usage: terminal 1 `pnpm server` (MCP server on :8888), terminal 2 `pnpm web`.
// The gateway URL is read from SMART_GATEWAY_URL in the root .env (omit for a direct provider).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { zValidator } from "@hono/zod-validator";
import { LogLevel, pyJsonDumps, setupLogging } from "@shyftlabs/continuum-core";
import { PROVENANCE_LABELS_KEY, REVIEWED_KEY } from "@shyftlabs/continuum-memory";
import { bindPrincipal } from "@shyftlabs/continuum-session";
import { Hono, type ValidationTargets } from "hono";
import { z } from "zod";
import { fastapiDetail } from "../../_shared/fastapi-422.ts";
import { LocalShopAgent } from "./agent.ts";
import { defaultConfig } from "./config.ts";

type Dict = Record<string, unknown>;

/** The memory client surface the routes use. */
export interface WebMemoryClient {
  isEnabled: boolean;
  getAll(options: {
    userId: string;
  }): Promise<{ id: string; memory: string; metadata?: unknown }[]>;
  delete(memoryId: string): Promise<unknown>;
  markReviewed(memoryId: string, options: { reviewer: string }): Promise<unknown>;
  deleteAll(options: { userId: string }): Promise<unknown>;
}

/** Module state (Python's globals); tests replace `agent` or `getMemoryClient`. */
export const state: {
  agent: LocalShopAgent | null;
  initError: string | null;
  getMemoryClient: () => WebMemoryClient | null;
} = {
  agent: null,
  initError: null,
  getMemoryClient: () => {
    const agent = state.agent;
    if (!agent?._initialized) return null;
    const client = (agent._container?.memoryClient ?? null) as WebMemoryClient | null;
    return client?.isEnabled ? client : null;
  },
};

export const HTML_PAGE: string = readFileSync(
  fileURLToPath(new URL("../public/index.html", import.meta.url)),
  "utf8",
);

// Sessions record an owner, and the framework will not load or save one unless the caller says who
// it is. NOTE FOR ANYONE COPYING THIS: `user_id` is typed into a box in the browser, NOT a verified
// identity; binding it is only defensible in a local single-user demo with no login. A real
// deployment binds an id derived from a credential it checked:
//   const user = verifyJwt(c.req.header("Authorization")); bindPrincipal(user.id, () => ...)

export const ChatRequest = z.object({
  message: z.string(),
  user_id: z.string(),
  conversation_id: z.string(),
});
const ClearMemoryRequest = z.object({ user_id: z.string() });
const DeleteMemoryRequest = z.object({ memory_id: z.string() });
const ApproveMemoryRequest = z.object({ memory_id: z.string(), user_id: z.string() });

/** zod validation answering like FastAPI: 422 with a `detail` list. */
export const valid = <T extends z.ZodTypeAny, K extends keyof ValidationTargets>(
  target: K,
  schema: T,
) =>
  zValidator(target, schema, (r, c) => {
    if (!r.success) return c.json({ detail: fastapiDetail(r.error.issues, target, r.data) }, 422);
  });

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const notConnected = (): string =>
  `Agent not connected to MCP server. ${state.initError || "Start the MCP server with: pnpm server"}`;
const sseLine = (payload: Dict): string => `data: ${pyJsonDumps(payload)}\n\n`;

/**
 * Drive `lines` with `principal` bound around every step: an async generator resumes in its
 * caller's context, so one bindPrincipal around its creation would be gone by the first chunk.
 */
export async function* withPrincipal(
  principal: string,
  lines: AsyncIterable<string>,
): AsyncGenerator<string> {
  const it = lines[Symbol.asyncIterator]();
  for (;;) {
    const step = await bindPrincipal(principal, () => it.next());
    if (step.done) return;
    yield step.value;
  }
}

/** A text/event-stream response over an async iterable of ready-made `data:` lines. */
export function eventStream(lines: AsyncIterable<string>, headers: Dict = {}): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for await (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      ...(headers as Record<string, string>),
    },
  });
}

/** `fn` wrapped so a failure is reported as `{success: false, error}`, never a 500. */
async function memoryCall(fn: (client: WebMemoryClient) => Promise<Dict>): Promise<Dict> {
  const client = state.getMemoryClient();
  if (!client) return { success: false, error: "Memory not available" };
  try {
    return await fn(client);
  } catch (e) {
    return { success: false, error: errText(e) };
  }
}

const metaKey = (metadata: unknown, key: string): unknown =>
  metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
    ? ((metadata as Dict)[key] ?? null)
    : null;

export const app = new Hono();

app.get("/", (c) => c.html(HTML_PAGE));

app.post("/chat", valid("json", ChatRequest), async (c) => {
  const req = c.req.valid("json");
  const agent = state.agent;
  if (!agent?._initialized) return c.json({ response: notConnected() });
  const response = await bindPrincipal(req.user_id, () =>
    agent.chat(req.message, req.user_id, req.conversation_id),
  );
  return c.json({ response });
});

app.post("/chat/stream", valid("json", ChatRequest), (c) => {
  const req = c.req.valid("json");
  const agent = state.agent;
  if (!agent?._initialized) {
    const msg = notConnected();
    return eventStream(
      (async function* () {
        yield sseLine({ type: "error", error: msg });
      })(),
    );
  }
  // The binding has to follow the stream: it is consumed after this handler has returned.
  const lines = agent.chatStream(req.message, req.user_id, req.conversation_id);
  return eventStream(withPrincipal(req.user_id, lines), {
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
  });
});

app.get("/memory/list", valid("query", z.object({ user_id: z.string() })), async (c) => {
  const { user_id } = c.req.valid("query");
  return c.json(
    await memoryCall(async (client) => {
      const entries = await client.getAll({ userId: user_id });
      // `labels` is the provenance stamp: the taint the run carried when this row was written, so a
      // fact laundered out of an injected tool result is distinguishable from one the user stated.
      // null, not [], for an unstamped row. Only these keys are surfaced; the rest of a row's
      // metadata holds session and user ids this listing need not expose.
      return {
        success: true,
        memories: entries.map((e) => ({
          id: e.id,
          text: e.memory,
          labels: metaKey(e.metadata, PROVENANCE_LABELS_KEY),
          // Mutually exclusive with `labels`: markReviewed removes the label as it writes the record.
          reviewed: metaKey(e.metadata, REVIEWED_KEY),
        })),
      };
    }),
  );
});

app.post("/memory/delete", valid("json", DeleteMemoryRequest), async (c) => {
  const req = c.req.valid("json");
  return c.json(
    await memoryCall(async (client) => {
      await client.delete(req.memory_id);
      return { success: true };
    }),
  );
});

/**
 * Human review: clear a row's provenance label and record who cleared it. The reviewer here is the
 * end user, which suits a demo; a real deployment wants a staff identity. A failure is reported,
 * not raised: the panel renders `error`, while a 500 would leave the reviewer unsure.
 */
app.post("/memory/approve", valid("json", ApproveMemoryRequest), async (c) => {
  const req = c.req.valid("json");
  return c.json(
    await memoryCall(async (client) => {
      await client.markReviewed(req.memory_id, { reviewer: req.user_id });
      return { success: true };
    }),
  );
});

app.post("/memory/clear", valid("json", ClearMemoryRequest), async (c) => {
  const req = c.req.valid("json");
  return c.json(
    await memoryCall(async (client) => {
      await client.deleteAll({ userId: req.user_id });
      return { success: true, message: `All memories cleared for user '${req.user_id}'` };
    }),
  );
});

app.get("/status", (c) => {
  const agent = state.agent;
  return c.json({
    ready: Boolean(agent?._initialized),
    error: state.initError,
    tools: (agent?.tools ?? []).map((t) => t.function.name),
  });
});

/** Create and initialise the agent (FastAPI lifespan startup). */
export async function startAgent(agent = new LocalShopAgent(defaultConfig)): Promise<void> {
  state.agent = agent;
  try {
    await agent.initialize();
    console.log(`✓ Agent ready — ${agent.tools.length} tools loaded`);
  } catch (e) {
    state.initError = errText(e);
    console.log(`✗ Agent init failed: ${errText(e)}`);
    console.log("Is the MCP server running?  pnpm server");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("./register.ts");
  const { serve } = await import("@hono/node-server");
  setupLogging({ level: LogLevel.INFO });
  await startAgent();
  const gatewayUrl = process.env.SMART_GATEWAY_URL;
  console.log("Gateway Shop Web UI at http://localhost:8081");
  console.log("Make sure MCP server is running:  pnpm server");
  console.log(
    gatewayUrl
      ? `Smart Gateway: ${gatewayUrl}`
      : "No gateway configured — using direct LLM provider",
  );
  const server = serve({ fetch: app.fetch, port: 8081, hostname: "0.0.0.0" });
  process.once("SIGINT", () => {
    server.close();
    const agent = state.agent;
    void Promise.race([
      agent?._initialized ? agent.close() : null,
      new Promise((r) => setTimeout(r, 1000)),
    ]).finally(() => process.exit(0));
  });
}
