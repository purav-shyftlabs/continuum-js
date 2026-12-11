// Ported from playground/gateway-multi-agent-shop/headroom_multiagent_test.py: a headless proof that
// the per-run Headroom compressor isolation holds across Continuum's multi-agent execution
// boundaries. Does the CCR retrieve-authorization boundary (HeadroomCompressor.issuedHashes) behave
// when agents fan out (parallel/scatter) or hand off?
//
// TIER 1: deterministic mechanism proof (default; needs only the sidecar). Exercises the real
//   compressor and ContextVar functions the runner uses (enterRunCompressor, getHeadroomCompressor,
//   apply, resolveRetrieve) in the task shapes the workflow engine uses:
//     parallel = concurrent branches, each in its own copied async context (Python create_task)
//     handoff  = a nested enter in the same async context (executor re-entry)
//   No LLM in the loop, so every assertion is provable.
// TIER 2: true end to end (opt-in: E2E=1; needs the MCP server on :8890 and LLM keys). Drives the
//   real ParallelAgent and the real handoff through createWorkflow(...).chat(...), checking the
//   parallel run uses a distinct compressor per branch and the handoff run shares one.
//
// PORT NOTE: the Headroom sidecar and the Smart Gateway both default to :8787. This script is
// about Headroom, so do not run the gateway: leave SMART_GATEWAY_URL unset and give :8787 to the
// sidecar.
//
//   # sidecar:  cd extensions/headroom && HEADROOM_CCR_BACKEND=memory \
//   #           HEADROOM_OFFLINE=1 HF_HUB_OFFLINE=1 uv run headroom proxy --port 8787
//   node --import ../_shared/load-env.ts scripts/headroom-multiagent.live.ts         # tier 1
//   E2E=1 node --import ../_shared/load-env.ts scripts/headroom-multiagent.live.ts   # + tier 2
import { type ChildProcess, spawn } from "node:child_process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

process.env.HEADROOM_ENABLED = "true"; // the whole point of this rig; set before any SDK import

const { ContextVar } = await import("@shyftlabs/continuum-core");
const hc = await import("@shyftlabs/continuum-headroom");
type Compressor = InstanceType<typeof hc.HeadroomCompressor>;
type Message = Parameters<Compressor["apply"]>[0][number];

const SIDECAR_BASE = process.env.HEADROOM_API_BASE ?? "http://127.0.0.1:8787";
const RESULTS: [string, string, string][] = [];

function record(name: string, ok: boolean, detail = ""): void {
  const status = ok ? "PASS" : "FAIL";
  RESULTS.push([status, name, detail]);
  console.log(`  [${status}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function skip(name: string, why: string): void {
  RESULTS.push(["SKIP", name, why]);
  console.log(`  [SKIP] ${name} — ${why}`);
}

async function sidecarUp(): Promise<boolean> {
  try {
    await fetch(`${SIDECAR_BASE}/health`, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

// Each call runs `fn` in a copied async context, like asyncio.create_task: a ContextVar set inside
// stays inside.
const taskVar = new ContextVar<number>("task", { default: 0 });
let taskCount = 0;
const task = <T>(fn: () => Promise<T>): Promise<T> => taskVar.run(++taskCount, fn);

/** Resolves once `n` callers are waiting (asyncio.Barrier), forcing a genuine interleave. */
function barrier(n: number): () => Promise<void> {
  let waiting = 0;
  let release: () => void = () => {};
  const all = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    if (++waiting === n) release();
    return all;
  };
}

// A read(config) → write(config) message list: the read is provably STALE (a write on the same path
// follows), so the sidecar's read-lifecycle transform must crush it to a marker and issue a CCR
// retrieve hash. Big content so the crush is unambiguous. No LLM decides anything here.
const BIG_CONFIG = Array.from(
  { length: 120 },
  (_, i) =>
    `service_${i}:\n  replicas: ${i}\n  pool_max_size: ${10 + i}\n  ` +
    `timeout_ms: ${1000 + i * 7}\n  region: us-east-${i % 4}\n  notes: ` +
    `'auto-generated line ${i} — filler to make the payload worth crushing'`,
).join("\n");

const toolCall = (id: string, name: string, args: string) => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
});
const STALE_READ_WRITE = [
  { role: "user", content: "Read cluster.yaml, then bump every pool size and save it." },
  toolCall("call_read", "read", '{"path": "cluster.yaml"}'),
  { role: "tool", tool_call_id: "call_read", content: BIG_CONFIG },
  toolCall("call_write", "write", '{"path": "cluster.yaml", "content": "pool_max_size: 50"}'),
  { role: "tool", tool_call_id: "call_write", content: "Wrote 17 bytes to cluster.yaml." },
  { role: "user", content: "Confirm the new pool sizes." },
] as unknown as Message[];

/** Run a real compress via `comp` and return one freshly issued CCR hash, or null. */
async function issueAHash(comp: Compressor): Promise<string | null> {
  await comp.apply(STALE_READ_WRITE, "gpt-4o-mini");
  return [...comp.issuedHashes][0] ?? null;
}

const restored = (served: string): boolean => !served.includes("not issued") && served.length > 40;

// ── TIER 1: deterministic mechanism proof ────────────────────────────────────

/** The concurrent fan-out ParallelAgent/ScatterAgent use gives each branch its OWN compressor. */
async function t1ParallelIsolatesCompressors(): Promise<void> {
  const captured = new Map<number, Compressor>();
  const ready = barrier(2);
  const branch = (i: number) =>
    task(async () => {
      const token = hc.enterRunCompressor(); // exactly what runner.run does
      try {
        await ready();
        captured.set(i, hc.getHeadroomCompressor());
      } finally {
        hc.exitRunCompressor(token);
      }
    });
  await Promise.all([branch(0), branch(1)]);
  const a = captured.get(0);
  const b = captured.get(1);
  record(
    "T1 parallel: each branch got its OWN compressor instance",
    a !== undefined && b !== undefined && a !== b,
  );
  record(
    "T1 parallel: branches have separate issued-hash sets",
    a !== undefined && b !== undefined && a.issuedHashes !== b.issuedHashes,
    "distinct issuedHashes",
  );
}

/** A handoff re-enters in the same context: the nested enter no-ops and the target inherits. */
async function t1HandoffSharesCompressor(): Promise<void> {
  const top = hc.enterRunCompressor(); // top-level runner.run bind
  try {
    const sourceComp = hc.getHeadroomCompressor();
    const nested = hc.enterRunCompressor(); // the handoff target's nested bind
    const targetComp = hc.getHeadroomCompressor();
    try {
      record("T1 handoff: nested bind no-ops (returns null token)", nested === null);
      record("T1 handoff: target inherits the SAME compressor instance", sourceComp === targetComp);
    } finally {
      hc.exitRunCompressor(nested);
    }
  } finally {
    hc.exitRunCompressor(top);
  }
}

/** THE security property: a hash issued in run A must NOT authorize a retrieve in run B. */
async function t1CrossRunHashRejected(): Promise<void> {
  if (!(await sidecarUp())) {
    skip("T1 cross-run hash rejected", "sidecar down — needs real /v1/compress");
    return;
  }
  let hashA: string | null = null;
  let openGate: () => void = () => {};
  let finish: () => void = () => {};
  const gate = new Promise<void>((r) => {
    openGate = r;
  });
  const done = new Promise<void>((r) => {
    finish = r;
  });

  const runA = task(async () => {
    const token = hc.enterRunCompressor();
    try {
      const compA = hc.getHeadroomCompressor();
      hashA = await issueAHash(compA);
      if (hashA) {
        // positive control: run A can retrieve its OWN hash
        const served = await compA.resolveRetrieve(hashA);
        record(
          "T1 same-run: run A retrieves its OWN issued hash",
          restored(served),
          `${served.length} chars restored`,
        );
      }
      openGate(); // let run B try A's hash while A's compressor is still live
      await done;
    } finally {
      hc.exitRunCompressor(token);
    }
  });
  const runB = task(async () => {
    const token = hc.enterRunCompressor(); // separate context → fresh compressor
    try {
      await gate;
      const h = hashA as string | null;
      if (!h) {
        skip("T1 cross-run hash rejected", "sidecar issued no CCR hash for the payload");
        return;
      }
      const result = await hc.getHeadroomCompressor().resolveRetrieve(h);
      record(
        "T1 cross-run: run B is DENIED run A's hash (anti-forgery)",
        result.includes("not issued"),
        `hash=${h.slice(0, 12)}… rejected`,
      );
    } finally {
      finish();
      hc.exitRunCompressor(token);
    }
  });
  await Promise.all([runA, runB]);
}

/** A hash issued BEFORE a handoff stays retrievable AFTER it (the target shares the compressor). */
async function t1PreHandoffHashSurvives(): Promise<void> {
  if (!(await sidecarUp())) {
    skip("T1 pre-handoff hash survives", "sidecar down — needs real /v1/compress");
    return;
  }
  const top = hc.enterRunCompressor();
  try {
    const h = await issueAHash(hc.getHeadroomCompressor());
    if (!h) {
      skip("T1 pre-handoff hash survives", "sidecar issued no CCR hash for the payload");
      return;
    }
    const nested = hc.enterRunCompressor(); // handoff → target re-entry (nested no-op bind)
    try {
      const served = await hc.getHeadroomCompressor().resolveRetrieve(h);
      record(
        "T1 handoff: target retrieves a hash issued PRE-handoff",
        restored(served),
        `${served.length} chars restored post-handoff`,
      );
    } finally {
      hc.exitRunCompressor(nested);
    }
  } finally {
    hc.exitRunCompressor(top);
  }
}

// ── TIER 2: true end to end (opt-in) ─────────────────────────────────────────

const portOpen = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 500 });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });

async function startMcpServer(): Promise<ChildProcess | null> {
  if (await portOpen(8890)) return null; // already running
  const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const proc = spawn(process.execPath, [server], { stdio: "ignore" });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await portOpen(8890)) return proc;
    await new Promise((r) => setTimeout(r, 300));
  }
  proc.kill();
  throw new Error("MCP server on :8890 did not come up");
}

/**
 * Drive the real ParallelAgent and the real handoff, counting the distinct per-run compressors
 * that compressed: parallel → one per branch; handoff → one shared.
 */
async function t2RealWorkflows(): Promise<void> {
  await import("@shyftlabs/continuum-runtime");
  await import("@shyftlabs/continuum-llm-openai/register");
  await import("../../_shared/providers.ts");
  const { createWorkflow } = await import("../src/workflows/index.ts");
  const { bindPrincipal } = await import("@shyftlabs/continuum-session");

  // shortcut: ESM exports cannot be patched like Python's hc.new_run_compressor, so this counts the
  // compressors that ran apply(); a branch that never compressed is not counted.
  const seen = new Set<Compressor>();
  const realApply = hc.HeadroomCompressor.prototype.apply;
  hc.HeadroomCompressor.prototype.apply = function (this: Compressor, ...args) {
    seen.add(this);
    return realApply.apply(this, args);
  };

  const runMode = async (mode: string, query: string): Promise<[number, string]> => {
    seen.clear();
    const wf = createWorkflow(mode);
    await wf.initialize();
    // Owned session: the driver has to identify itself like any caller.
    const reply = await bindPrincipal("e2e", () => wf.chat(query, "e2e", `e2e-${mode}`));
    await wf.close();
    return [seen.size, reply];
  };

  try {
    const [nPar, parReply] = await runMode("parallel", "Find good food for dogs and for cats.");
    record(
      "T2 parallel: real ParallelAgent created >=2 distinct compressors (per-branch)",
      nPar >= 2,
      `${nPar} distinct per-run compressors; reply ${parReply.length} chars`,
    );
    const [nHo, hoReply] = await runMode(
      "handoff",
      "Find a cat toy under $15 and add it to my cart.",
    );
    record(
      "T2 handoff: real handoff shared ONE compressor across the chain",
      nHo === 1,
      `${nHo} distinct per-run compressor(s); reply ${hoReply.length} chars`,
    );
  } finally {
    hc.HeadroomCompressor.prototype.apply = realApply;
  }
}

async function main(): Promise<number> {
  const up = await sidecarUp();
  console.log(`${up ? "✓ sidecar healthy" : "⚠️  sidecar DOWN"} at ${SIDECAR_BASE}`);
  if (!up) {
    console.log(
      "   Restart: cd extensions/headroom && HEADROOM_CCR_BACKEND=memory " +
        "HEADROOM_OFFLINE=1 HF_HUB_OFFLINE=1 uv run headroom proxy --port 8787",
    );
  }

  console.log("\n── TIER 1 — deterministic mechanism proof ──");
  await t1ParallelIsolatesCompressors();
  await t1HandoffSharesCompressor();
  await t1CrossRunHashRejected();
  await t1PreHandoffHashSurvives();

  if (process.env.E2E === "1") {
    console.log("\n── TIER 2 — true end-to-end (real workflows) ──");
    const server = await startMcpServer();
    try {
      await t2RealWorkflows();
    } catch (e) {
      record("T2 real workflows", false, `error: ${(e as Error).name}: ${(e as Error).message}`);
    } finally {
      server?.kill();
    }
  } else {
    console.log("\n── TIER 2 skipped (set E2E=1 + start the MCP server to run real workflows) ──");
  }

  const count = (s: string) => RESULTS.filter(([status]) => status === s).length;
  const line = "=".repeat(60);
  console.log(
    `\n${line}\n  ${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped\n${line}`,
  );
  return count("FAIL") ? 1 : 0;
}

// Exit explicitly: the shared Redis session socket stays open after shutdown (SHARED_SERVICES_ENABLED)
// and would keep Node's event loop alive, where Python's asyncio.run returns and the interpreter exits.
process.exit(await main());
