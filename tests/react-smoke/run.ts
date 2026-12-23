// Plain React check (no Next.js): installs the packed tarball into a Vite app, builds the useAgent
// page, and serves it from Express and NestJS (SSE through pipeToNodeResponse) and from Bun and
// Deno (toResponse), each in turn, against a local
// OpenAI stub, and drives it in headless Chromium: send, stop, error, an image part, a run that
// pauses for approval and resumes, a tool call, a handoff, reasoningEffort and streamed structured
// output (partialObjects in the browser). Needs `pnpm build` and `node tools/pack-bundle.mjs <dir>` first.
//   node tests/react-smoke/run.ts <dir with the .tgz>     (KEEP=1 keeps the app)
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  APPROVE_INPUT,
  browserChecks,
  DIET_INPUT,
  EFFORT_INPUT,
  FAIL_INPUT,
  HANDOFF_INPUT,
  installPlaywright,
  NAME_INPUT,
  SLOW_INPUT,
  type StubState,
  TOOL_INPUT,
} from "../next-smoke/browser.ts";

const packDir = resolve(process.argv[2] ?? "dist-pack");
const tgz = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
if (!tgz) throw new Error(`no .tgz in ${packDir}`);

const stubState: StubState = { slowAborted: false };
const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "gpt-4o-mini", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const reply = (text: string) =>
  `${chunk({ role: "assistant", content: text }, null) + chunk({}, "stop")}data: [DONE]\n\n`;
const stub = createServer((request, res) => {
  let raw = "";
  request.on("data", (c) => {
    raw += c;
  });
  request.on("end", () => {
    if (raw.includes(FAIL_INPUT)) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "stub failure", type: "server_error" } }));
      return;
    }
    if (request.url?.endsWith("/embeddings")) {
      // One fixed unit vector for every text, so a search always finds what was stored.
      const input = (JSON.parse(raw) as { input: string | string[] }).input;
      const texts = Array.isArray(input) ? input : [input];
      const embedding = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          object: "list",
          data: texts.map((_, index) => ({ object: "embedding", index, embedding })),
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 1, total_tokens: 1 },
        }),
      );
    }
    if (!raw.includes('"stream":true')) {
      // Non-streamed calls: a handoff target's own loop, and mem0's memory extraction.
      const veg = raw.includes("vegetarian");
      let content = raw.includes("Bill.") ? "from billing" : "ok";
      // mem0ai 3.3.1's extraction prompt (one ADD pass) answers {"memory": [{ id, text }]}.
      if (raw.includes("Memory Extractor"))
        content = JSON.stringify({ memory: veg ? [{ id: "0", text: "Is vegetarian" }] : [] });
      const message = { role: "assistant", content };
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "gpt-4o-mini",
          choices: [{ index: 0, finish_reason: "stop", message }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (raw.includes(SLOW_INPUT)) {
      let n = 0;
      const timer = setInterval(() => {
        if (++n > 40) {
          clearInterval(timer);
          res.end(reply(""));
        } else res.write(chunk({ content: `tick${n} ` }, null));
      }, 250);
      res.on("close", () => {
        if (n <= 40) stubState.slowAborted = true;
        clearInterval(timer);
      });
      return;
    }
    type Msg = { role: string; content: unknown };
    const body = JSON.parse(raw) as { messages: Msg[]; reasoning_effort?: string };
    const last = body.messages.at(-1) as Msg;
    // Every system message: the prompt, then recalled memories in their own message.
    const system = body.messages
      .filter((m) => m.role === "system")
      .map((m) => String(m.content))
      .join("\n");
    const toolCall = (name: string, args: object) => {
      const call = {
        index: 0,
        id: "call_1",
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      };
      res.end(
        `${chunk({ role: "assistant", tool_calls: [call] }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`,
      );
    };
    if (system.includes("Bill.")) return res.end(reply("from billing"));
    if (system.includes("Plan.")) {
      // The structured answer in small pieces, so the page sees several partial objects.
      const pieces = '{"intent":"buy","steps":["pick","pay"]}'.match(/.{1,6}/g) ?? [];
      return res.end(pieces.map((p) => chunk({ content: p }, null)).join("") + reply(""));
    }
    if (last.role === "tool") {
      // The tool's real result must be in the transcript (not APPROVAL DENIED).
      const result = String(last.content);
      if (/"sent":\s*"x"/.test(result)) return res.end(reply("approved done"));
      if (/"found":\s*"q"/.test(result)) return res.end(reply("lookup done"));
      if (result.includes("from billing")) return res.end(reply("handoff done"));
      return res.end(reply(`tool: ${result}`));
    }
    const said = JSON.stringify(last.content);
    if (said.includes(APPROVE_INPUT)) return toolCall("ops__send", { text: "x" });
    if (said.includes(TOOL_INPUT)) return toolCall("ops__lookup", { query: "q" });
    if (said.includes(HANDOFF_INPUT)) return toolCall("handoff_to_billing", {});
    if (said.includes(NAME_INPUT))
      return res.end(reply(raw.includes("my name is Ada") ? "history has Ada" : "no history"));
    if (said.includes(DIET_INPUT))
      return res.end(reply(system.includes("vegetarian") ? "memory has vegetarian" : "no memory"));
    if (said.includes(EFFORT_INPUT)) return res.end(reply(`effort ${body.reasoning_effort}`));
    if (raw.includes('"image_url"')) return res.end(reply("saw image"));
    res.end(reply("streamed reply"));
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

const freePort = (): Promise<number> =>
  new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });

const app = mkdtempSync(join(tmpdir(), "continuum-vite-"));
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: app, stdio: "inherit" });
// Redis (sessions) and Qdrant (mem0) in throwaway containers on free ports; VITE_SMOKE_INFRA=0 or no
// docker skips the session and memory checks.
const tag = `continuum-vite-smoke-${process.pid}`;
const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const hostPort = (name: string, port: number) =>
  Number(
    docker(["port", name, String(port)])
      .split(":")
      .pop(),
  );
let infra: { redis: number; qdrant: number } | null = null;
if (process.env.VITE_SMOKE_INFRA !== "0") {
  try {
    docker([
      "run",
      "-d",
      "--rm",
      "--name",
      `${tag}-redis`,
      "-p",
      "127.0.0.1::6379",
      "redis:7-alpine",
      "redis-server",
      "--requirepass",
      "smoke-pass",
    ]);
    docker([
      "run",
      "-d",
      "--rm",
      "--name",
      `${tag}-qdrant`,
      "-p",
      "127.0.0.1::6333",
      "qdrant/qdrant:v1.18.3",
    ]);
    infra = { redis: hostPort(`${tag}-redis`, 6379), qdrant: hostPort(`${tag}-qdrant`, 6333) };
    // Qdrant can take a while to start on a loaded machine; a store that never answers would hang
    // the memory checks, so skip them instead.
    let ready = false;
    for (let i = 0; i < 240 && !ready; i++) {
      ready = await fetch(`http://127.0.0.1:${infra.qdrant}/readyz`).then(
        (r) => r.ok,
        () => false,
      );
      if (!ready) await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) {
      infra = null;
      throw new Error("Qdrant did not become ready in 120 s");
    }
  } catch (e) {
    console.log(`skip session and memory checks: ${(e as Error).message.split("\n")[0]}`);
  }
}
const infraEnv = infra
  ? {
      SESSION_REDIS_HOST: "127.0.0.1",
      SESSION_REDIS_PORT: String(infra.redis),
      SESSION_REDIS_PASSWORD: "smoke-pass",
      // A local plaintext Redis with a test password.
      CONTINUUM_ALLOW_INSECURE: "1",
      MEMORY_ENABLED: "true",
      VECTOR_STORE_PROVIDER: "qdrant",
      QDRANT_HOST: "127.0.0.1",
      QDRANT_PORT: String(infra.qdrant),
      EMBEDDER_PROVIDER: "openai",
      EMBEDDER_MODEL: "text-embedding-3-small",
      EMBEDDER_API_BASE: `${base}/v1`,
      EMBEDDER_API_KEY: "sk-test-stub",
      MEMORY_LLM_MODEL: "gpt-4o-mini",
    }
  : { MEMORY_ENABLED: "false" };
let failed = false;
const pwDir = installPlaywright();
try {
  cpSync(new URL("app", import.meta.url), app, { recursive: true });
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "vite-smoke", private: true, type: "module" }),
  );
  writeFileSync(
    join(app, "vite.config.mjs"),
    'import react from "@vitejs/plugin-react";\nexport default { plugins: [react()] };\n',
  );
  cpSync(join(packDir, tgz), join(app, tgz));
  sh("npm", [
    "install",
    "--no-audit",
    "--no-fund",
    `./${tgz}`,
    "react@19.1.1",
    "react-dom@19.1.1",
    "express@5.1.0",
    "vite@6.3.5",
    "@vitejs/plugin-react@4.5.0",
    "zod@3.23.8",
    "@nestjs/core@12.6.3",
    "@nestjs/common@12.6.3",
    "@nestjs/platform-express@12.6.3",
    "reflect-metadata@0.2.2",
    "rxjs@7.8.2",
    "bun@1.4.5",
    "deno@2.9.6",
  ]);
  sh("npx", ["vite", "build"]);
  const bin = (name: string) => join(app, "node_modules/.bin", name);
  // The same page and checks against each server; ids get a per-server suffix so no session or
  // memory carries over from one server to the next.
  const SERVERS: [string, string, string[]][] = [
    ["express", "node", ["server.mjs"]],
    ["nestjs", "node", ["nest-server.mjs"]],
    ["bun", bin("bun"), ["fetch-server.mjs"]],
    ["deno", bin("deno"), ["run", "-A", "fetch-server.mjs"]],
  ];
  // SMOKE_SERVERS=bun,deno runs only those.
  const only = process.env.SMOKE_SERVERS?.split(",");
  for (const [name, cmd, args] of SERVERS.filter(([n]) => !only || only.includes(n))) {
    stubState.slowAborted = false;
    const port = await freePort();
    const server = spawn(cmd, args, {
      cwd: app,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        PORT: String(port),
        OPENAI_API_KEY: "sk-test-stub",
        OPENAI_BASE_URL: `${base}/v1`,
        SMART_GATEWAY_URL: "",
        LANGFUSE_ENABLED: "false",
        MEMORY_HISTORY_DB_PATH: join(app, `memory-history-${name}.db`),
        ...infraEnv,
      },
    });
    try {
      const origin = `http://127.0.0.1:${port}`;
      // Up to 3 minutes: the server warms up mem0 (creates its Qdrant collections) before listening.
      let up = false;
      for (let i = 0; i < 360 && !up; i++) {
        up = await fetch(`${origin}/chat`).then(
          (r) => r.ok,
          () => false,
        );
        if (!up) await new Promise((r) => setTimeout(r, 500));
      }
      if (!up) {
        console.log(`FAIL react+${name} server did not start`);
        failed = true;
        continue;
      }
      const checks = await browserChecks(
        pwDir,
        origin,
        stubState,
        false,
        true,
        infra !== null,
        name,
      );
      for (const line of checks) {
        console.log(line.replace(/^(ok|FAIL) /, `$1 react+${name} `));
        if (line.startsWith("FAIL")) failed = true;
      }
    } finally {
      server.kill();
    }
  }
} finally {
  stub.close();
  if (process.env.VITE_SMOKE_INFRA !== "0") {
    try {
      docker(["rm", "-f", `${tag}-redis`, `${tag}-qdrant`]);
    } catch {
      // never started (no docker)
    }
  }
  rmSync(pwDir, { recursive: true, force: true });
  if (process.env.KEEP) console.log(`kept ${app}`);
  else rmSync(app, { recursive: true, force: true });
}
if (failed) process.exit(1);
