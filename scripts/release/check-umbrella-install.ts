// Install check for the umbrella (no network to an LLM, nothing published): packs every published
// package, installs the `shyftlabs-continuum` tarball with npm into an empty app (overrides point every
// `@shyftlabs/continuum-*` dependency at its tarball), then runs a script that imports only
// `shyftlabs-continuum` and runs one OpenAI and one Anthropic agent against a local HTTP stub.
// Prints the install size and package count. Needs `pnpm build` first.
//   node scripts/release/check-umbrella-install.ts [dir with .tgz files]     (KEEP=1 keeps the app)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const UMBRELLA = "shyftlabs-continuum";

// The app's only import is the umbrella. Both vendor SDKs read their base URL from the environment,
// so the stub answers the OpenAI chat-completions and the Anthropic messages calls.
const APP = `import { createServer } from "node:http";
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const anthropic = req.url.includes("/messages");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(anthropic
      ? { id: "msg_stub", type: "message", role: "assistant", model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "from anthropic" }], stop_reason: "end_turn",
          stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
      : { id: "chatcmpl-stub", object: "chat.completion", created: 0, model: "gpt-4o-mini",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "from openai" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
Object.assign(process.env, {
  OPENAI_API_KEY: "sk-test-stub", OPENAI_BASE_URL: base + "/v1",
  ANTHROPIC_API_KEY: "sk-ant-test-stub", ANTHROPIC_BASE_URL: base,
  SMART_GATEWAY_URL: "", MEMORY_ENABLED: "false", LANGFUSE_ENABLED: "false",
});
const { AgentRunner, BaseAgent, listProviders, VERSION } = await import("${UMBRELLA}");
if (!listProviders().includes("mem0")) throw new Error("mem0 memory provider not registered (mem0ai did not load)");
const runner = new AgentRunner();
for (const [model, want] of [["gpt-4o-mini", "from openai"], ["claude-sonnet-4-5", "from anthropic"]]) {
  const r = await runner.run(new BaseAgent({ name: "a", instructions: "hi", model }), "hello");
  if (r.content !== want) throw new Error(model + ": got " + JSON.stringify(r.content));
  console.log("ok  " + model + " -> " + r.content);
}
console.log("ok  ${UMBRELLA} " + VERSION + ": LLM providers and mem0 registered on import");
server.close();
process.exit(0);
`;

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

const work = mkdtempSync(join(tmpdir(), "continuum-umbrella-"));
try {
  let packDir = process.argv[2] ? resolve(process.argv[2]) : join(work, "pack");
  if (!process.argv[2]) {
    mkdirSync(packDir);
    run("pnpm", ["-r", "--filter", "./packages/*", "pack", "--pack-destination", packDir], ROOT);
  }
  packDir = resolve(packDir);
  const tarballs = new Map<string, string>();
  for (const f of readdirSync(packDir).filter((f) => f.endsWith(".tgz"))) {
    const manifest = run("tar", ["-xOzf", join(packDir, f), "package/package.json"], ROOT);
    tarballs.set((JSON.parse(manifest) as { name: string }).name, `file:${join(packDir, f)}`);
  }
  const umbrella = tarballs.get(UMBRELLA);
  if (!umbrella) throw new Error(`no ${UMBRELLA} tarball in ${packDir}`);
  const app = join(work, "app");
  mkdirSync(app);
  const overrides = Object.fromEntries([...tarballs].filter(([n]) => n !== UMBRELLA));
  const pkg = {
    name: "umbrella-check",
    private: true,
    type: "module",
    dependencies: { [UMBRELLA]: umbrella },
    overrides,
  };
  writeFileSync(join(app, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(join(app, "index.mjs"), APP);
  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], app);
  process.stdout.write(run("node", ["index.mjs"], app));
  const size = run("du", ["-sk", "node_modules"], app).split("\t")[0];
  const lock = JSON.parse(readFileSync(join(app, "package-lock.json"), "utf8")) as {
    packages: Record<string, unknown>;
  };
  const count = Object.keys(lock.packages).filter((p) => p.includes("node_modules/")).length;
  console.log(`install: ${(Number(size) / 1024).toFixed(1)} MB in node_modules, ${count} packages`);
} finally {
  if (process.env.KEEP === "1") console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
