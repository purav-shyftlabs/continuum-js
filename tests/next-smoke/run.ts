// Deploy check in a Next.js app: installs the packed tarball, builds a route that imports
// `shyftlabs-continuum-ts` three ways (bundled by webpack, bundled by Turbopack, and left external),
// then runs each standalone build from its own folder with the app's node_modules hidden, as a
// Vercel deploy runs it with only the files the build traced. The route takes a digest, counts tokens
// and runs one OpenAI and one Anthropic agent against a local HTTP stub. Needs `pnpm build` and
// `node tools/pack-bundle.mjs <dir>` first.
//   node tests/next-smoke/run.ts <dir with the .tgz>     (KEEP=1 keeps the app)
import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const packDir = resolve(process.argv[2] ?? "dist-pack");
const tgz = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
if (!tgz) throw new Error(`no .tgz in ${packDir}`);

const ROUTE = `import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";
import { sha256Hex } from "shyftlabs-continuum-ts/core";
import { getContextWindowManager, prepareTokenizer } from "shyftlabs-continuum-ts/llm";

export const dynamic = "force-dynamic";
const run = async (model: string) => {
  const agent = new BaseAgent({ name: "assistant", instructions: "Be brief.", model });
  return (await new AgentRunner().run(agent, "hi")).content;
};
const t = async (f: () => unknown) => { try { return await f(); } catch (e) { return "ERR " + (e as Error).message; } };
export async function GET() {
  const msgs = [{ role: "user", content: "hello world, how are you today?" }];
  return Response.json({
    sha: await t(() => sha256Hex("abc")),
    tokens: await t(async () => { await prepareTokenizer("gpt-4o"); return getContextWindowManager().countTokens(msgs, "gpt-4o"); }),
    openai: await t(() => run("gpt-4o-mini")),
    anthropic: await t(() => run("claude-sonnet-4-5")),
  });
}
`;
const EXPECTED = {
  sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  tokens: 15,
  openai: "from openai",
  anthropic: "from anthropic",
};
const MODES: [string, Record<string, unknown>, string[]][] = [
  ["webpack", {}, []],
  ["turbopack", {}, ["--turbopack"]],
  ["external", { serverExternalPackages: ["shyftlabs-continuum-ts"] }, []],
];

const stub = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const anthropic = req.url?.includes("/messages");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        anthropic
          ? {
              id: "msg_stub",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "from anthropic" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }
          : {
              id: "chatcmpl-stub",
              object: "chat.completion",
              created: 0,
              model: "gpt-4o-mini",
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: { role: "assistant", content: "from openai" },
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            },
      ),
    );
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

const app = mkdtempSync(join(tmpdir(), "continuum-next-"));
const sh = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, {
    cwd: app,
    stdio: "inherit",
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  });
let failed = false;
try {
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "next-smoke", private: true }));
  cpSync(join(packDir, tgz), join(app, tgz));
  sh("npm", [
    "install",
    "--no-audit",
    "--no-fund",
    `./${tgz}`,
    "next@15.5.29",
    "react@19.1.1",
    "react-dom@19.1.1",
    "typescript@5.9.3",
    "@types/react@19.1.12",
    "@types/node@22.18.1",
  ]);
  cpSync(new URL("app", import.meta.url), join(app, "app"), { recursive: true });
  mkdirSync(join(app, "app/api/check"), { recursive: true });
  writeFileSync(join(app, "app/api/check/route.ts"), ROUTE);

  for (const [mode, config, flags] of MODES) {
    writeFileSync(
      join(app, "next.config.mjs"),
      `export default ${JSON.stringify({ output: "standalone", ...config })};`,
    );
    rmSync(join(app, ".next"), { recursive: true, force: true });
    sh("npx", ["next", "build", ...flags]);
    const deploy = join(app, `deploy-${mode}`);
    cpSync(join(app, ".next/standalone"), deploy, { recursive: true });
    const port = await freePort();
    renameSync(join(app, "node_modules"), join(app, "node_modules.hidden"));
    const server = spawn("node", ["server.js"], {
      cwd: deploy,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        PORT: String(port),
        HOSTNAME: "127.0.0.1",
        OPENAI_API_KEY: "sk-test-stub",
        OPENAI_BASE_URL: `${base}/v1`,
        ANTHROPIC_API_KEY: "sk-ant-test-stub",
        ANTHROPIC_BASE_URL: base,
        SMART_GATEWAY_URL: "",
        MEMORY_ENABLED: "false",
        LANGFUSE_ENABLED: "false",
      },
    });
    try {
      let got: unknown;
      for (let i = 0; i < 60 && got === undefined; i++) {
        got = await fetch(`http://127.0.0.1:${port}/api/check`).then(
          (r) => r.json(),
          () => undefined,
        );
        if (got === undefined) await new Promise((r) => setTimeout(r, 500));
      }
      const ok = JSON.stringify(got) === JSON.stringify(EXPECTED);
      console.log(`${ok ? "ok" : "FAIL"} ${mode}: ${JSON.stringify(got)}`);
      if (!ok) failed = true;
    } finally {
      server.kill();
      renameSync(join(app, "node_modules.hidden"), join(app, "node_modules"));
    }
  }
} finally {
  stub.close();
  if (process.env.KEEP) console.log(`kept ${app}`);
  else rmSync(app, { recursive: true, force: true });
}
if (failed) process.exit(1);
