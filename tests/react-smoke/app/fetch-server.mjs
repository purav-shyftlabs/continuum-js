// Bun.serve or Deno.serve (whichever runs this): the SSE route through toResponse, and the page.
import { readFile } from "node:fs/promises";
import { toResponse } from "shyftlabs-continuum-ts/agent";
import { DIST, respond, warmUp } from "./agent.mjs";

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

async function handler(req) {
  const { pathname } = new URL(req.url);
  if (req.method === "POST" && (pathname === "/api/stream" || pathname === "/api/plan")) {
    const body = pathname === "/api/stream" ? await req.json() : {};
    return respond(
      pathname,
      body,
      (events, options = {}) => toResponse(events, { ...options, signal: req.signal }),
      () => Response.json({ error: "no such paused run" }, { status: 404 }),
    );
  }
  const file = pathname === "/" || pathname === "/chat" ? "index.html" : pathname.slice(1);
  if (file.includes("..")) return new Response("bad path", { status: 400 });
  try {
    const type = TYPES[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream";
    return new Response(await readFile(new URL(file, DIST)), { headers: { "content-type": type } });
  } catch {
    return new Response("not found", { status: 404 });
  }
}

await warmUp();
const port = Number(process.env.PORT);
// idleTimeout 0: Bun closes a connection idle for 10 s by default, which cuts a slow stream.
if (globalThis.Bun)
  globalThis.Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, fetch: handler });
else globalThis.Deno.serve({ port, hostname: "127.0.0.1" }, handler);
console.log("listening");
