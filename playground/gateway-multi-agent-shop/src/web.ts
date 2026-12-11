// Ported from playground/gateway-multi-agent-shop/web.py: the web UI for every workflow mode via the
// Smart Gateway, on :8082.
//
// Usage:
//   Terminal 1: pnpm server   (MCP server on :8890)
//   Terminal 2: pnpm web      (Web UI on :8082)
//
// The gateway URL is read from SMART_GATEWAY_URL in the root .env (omit it for a direct provider).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { zValidator } from "@hono/zod-validator";
import { LogLevel, setupLogging } from "@shyftlabs/continuum-core";
import { bindPrincipal } from "@shyftlabs/continuum-session";
import { Hono } from "hono";
import { z } from "zod";
import { defaultConfig } from "./config.ts";
import {
  type BaseWorkflow,
  createWorkflow,
  errorText,
  MODES,
  systemOneStatus,
  systemOneUnavailable,
} from "./workflows/index.ts";

export const PORT = 8082;

export const workflows: Map<string, BaseWorkflow> = new Map();
export const initErrors: Map<string, string> = new Map();
/** Seams the tests replace (Python patches `web.create_workflow`). */
export const deps: { createWorkflow: typeof createWorkflow } = { createWorkflow };

export const ChatRequest = z.object({
  message: z.string(),
  user_id: z.string(),
  conversation_id: z.string(),
  mode: z.string().default("sequential"),
});
export type ChatRequest = z.input<typeof ChatRequest>;

export async function getWorkflow(mode: string): Promise<[BaseWorkflow | null, string | null]> {
  const cached = initErrors.get(mode);
  if (cached !== undefined) return [null, cached];
  if (!workflows.has(mode)) {
    try {
      const wf = deps.createWorkflow(mode);
      await wf.initialize();
      workflows.set(mode, wf);
    } catch (e) {
      // Some failures (an MCP ConnectTimeout) carry no message; name the type.
      const error = errorText(e) || (e as Error)?.constructor?.name || "Error";
      initErrors.set(mode, error);
      return [null, error];
    }
  }
  return [workflows.get(mode) as BaseWorkflow, null];
}

export const SYSTEM_ONE_MODES: string[] = Object.keys(MODES).filter((m) => MODES[m]?.systemOne);

/** Python `html.escape(s)` (quote=True). */
const escapeHtml = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");

/**
 * The System One modes, enabled only when .env names a backend that can be built (named and with
 * its key).
 */
function systemOneOptions(): string {
  const st = systemOneStatus();
  let label: string;
  let disabled = " disabled";
  if (st.ready) {
    label = `System One · ${st.backend}`;
    disabled = "";
  } else if (!st.configured) {
    label = "System One · set SYSTEM_ONE_BACKEND in .env to enable";
  } else {
    label = `System One · not ready: ${st.problem}`;
  }
  const options = SYSTEM_ONE_MODES.map((m) => `<option value="${m}"${disabled}>${m}</option>`);
  return `<optgroup label="${escapeHtml(label)}">${options.join("")}</optgroup>`;
}

/** Python `str(dict).replace("'", '"')` for the mode descriptions (plain strings, no quotes). */
const modeDescriptionsJs = (d: Record<string, string>): string =>
  `{${Object.entries(d)
    .map(([k, v]) => `"${k}": "${v}"`)
    .join(", ")}}`;

const HTML_PAGE = readFileSync(new URL("../public/index.html", import.meta.url), "utf8").replace(
  "__MODE_DESCRIPTIONS__",
  () => modeDescriptionsJs(defaultConfig.modeDescriptions),
);

export function index(): string {
  return HTML_PAGE.replace("__SYSTEM_ONE_OPTIONS__", () => systemOneOptions());
}

export async function chat(req: ChatRequest): Promise<{ response: string }> {
  const mode = req.mode ?? "sequential";
  if (!Object.hasOwn(MODES, mode)) {
    return { response: `Unknown mode '${mode}'. Choose from: ${Object.keys(MODES).join(", ")}` };
  }
  const unavailable = systemOneUnavailable(mode);
  if (unavailable) return { response: unavailable };
  const [wf, error] = await getWorkflow(mode);
  if (wf === null) {
    return {
      response: `Failed to initialize '${mode}' mode: ${error}. Is the MCP server running?`,
    };
  }
  // Sessions record an owner, and the framework will not load or save one unless the caller says
  // who it is.
  //
  // NOTE FOR ANYONE COPYING THIS: `req.user_id` is a value the browser sent. It is NOT a verified
  // identity, and binding it here is only defensible because this is a local single-user demo with
  // no login. A real deployment must bind an id derived from a credential it checked, or the
  // ownership check compares an attacker-supplied value against itself:
  //
  //     const user = await verifyJwt(c.req.header("Authorization"));
  //     await bindPrincipal(user.id, () => ...);
  const response = await bindPrincipal(req.user_id, () =>
    wf.chat(req.message, req.user_id, req.conversation_id),
  );
  return { response };
}

export function status(): Record<string, unknown> {
  return {
    modes: Object.keys(MODES),
    initialized: [...workflows.keys()],
    errors: Object.fromEntries(initErrors),
    mcp_url: defaultConfig.mcpUrl,
    gateway_mode: defaultConfig.gatewayMode,
    system_one: systemOneStatus(),
  };
}

export const app: Hono = new Hono();

// FastAPI's HTMLResponse header, byte for byte.
app.get("/", (c) => c.body(index(), 200, { "content-type": "text/html; charset=utf-8" }));
app.post(
  "/chat",
  zValidator("json", ChatRequest, (result, c) => {
    if (result.success) return;
    // FastAPI's request-validation response: 422 with pydantic's error list.
    const body = result.data as Record<string, unknown>;
    const detail = result.error.issues.map((i) => {
      const missing = body == null || typeof body !== "object" || !(String(i.path[0]) in body);
      return missing
        ? { type: "missing", loc: ["body", ...i.path], msg: "Field required", input: body }
        : {
            type: "string_type",
            loc: ["body", ...i.path],
            msg: "Input should be a valid string",
            input: body[String(i.path[0])],
          };
    });
    return c.json({ detail }, 422);
  }),
  async (c) => c.json(await chat(c.req.valid("json"))),
);
app.get("/status", (c) => c.json(status()));

/** Close every initialised workflow, each within 1 s (Python's lifespan shutdown). */
export async function shutdown(): Promise<void> {
  for (const wf of workflows.values()) {
    if (!wf._initialized) continue;
    const timeout = new Promise((resolve) => setTimeout(resolve, 1000).unref());
    await Promise.race([wf.close().catch(() => undefined), timeout]);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("@shyftlabs/continuum-runtime");
  await import("@shyftlabs/continuum-llm-openai/register");
  await import("../../_shared/providers.ts");
  const { serve } = await import("@hono/node-server");
  setupLogging({ level: LogLevel.INFO });
  const gatewayUrl = process.env.SMART_GATEWAY_URL;
  console.log("Gateway Multi-Agent Shop Web UI at http://localhost:8082");
  console.log("Make sure MCP server is running:  pnpm server");
  if (gatewayUrl) console.log(`Smart Gateway: ${gatewayUrl}`);
  else console.log("No gateway configured — using direct LLM provider");
  const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: PORT });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close();
      void shutdown().finally(() => process.exit(0));
    });
  }
}
