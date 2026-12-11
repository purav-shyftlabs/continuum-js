// Port of scripts/bench_memory_write_mode.py: how long SessionClient.addMessage takes to RETURN under
// each memory_write_mode, with a stubbed mem0 write whose latency you control. No infrastructure.
//   node scripts/bench-memory-write-mode.ts [--iterations 50] [--mem-latency-ms 250]
// 'sync' per-call time should track --mem-latency-ms; 'background' should be near zero.
import { parseArgs } from "node:util";
import {
  BackgroundTaskRegistry,
  PyDateTime,
  pyFixed,
  pyFloatRepr,
} from "@shyftlabs/continuum-core";
import {
  type BaseSessionProvider,
  type MemoryClientLike,
  SessionClient,
  SessionConfig,
  SessionMetadata,
} from "@shyftlabs/continuum-session";
import { isMain, runMain } from "./_lib/load-env.ts";

type Mode = "sync" | "background";
type Stats = { mean: number; p50: number; p95: number };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function metadata(sessionId = "bench-session"): SessionMetadata {
  const now = PyDateTime.now();
  return new SessionMetadata({
    sessionId,
    userId: "bench-user",
    agentId: "bench-agent",
    conversationId: "bench-conv",
    createdAt: now,
    lastAccessedAt: now,
  });
}

/** SessionClient with a stub provider and a mem0 `add()` that sleeps. */
function buildClient(
  mode: Mode,
  memLatencyMs: number,
  registry: BackgroundTaskRegistry,
): SessionClient {
  const mem = {
    isEnabled: true,
    add: async () => {
      await sleep(memLatencyMs);
      return { results: [] };
    },
    delete: async () => undefined,
  } as unknown as MemoryClientLike;
  const provider = {
    isInitialized: true,
    addMessage: async () => undefined,
    getSessionMetadata: async () => metadata(),
    close: async () => undefined,
  } as unknown as BaseSessionProvider;
  return new SessionClient({
    sessionConfig: new SessionConfig({ enabled: true, memory_write_mode: mode }),
    memoryClient: mem,
    provider,
    autoInitialize: false,
    backgroundTasks: registry,
  });
}

/** Per-call addMessage() return times (ms) for `mode`. */
async function measure(mode: Mode, iterations: number, memLatencyMs: number): Promise<number[]> {
  const registry = new BackgroundTaskRegistry(`bench-${mode}`);
  const client = buildClient(mode, memLatencyMs, registry);
  const timings: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await client.addMessage("bench-session", { role: "user", content: `benchmark message ${i}` });
    timings.push(performance.now() - start);
  }
  // Drain any backgrounded writes so they don't leak across modes.
  await registry.drain(30.0);
  return timings;
}

/** `statistics.median`. */
export function median(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) throw new Error("no median for empty data");
  const mid = Math.floor(n / 2);
  return n % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

const f = (x: number): string => pyFixed(x, 2).padStart(8);

/** One table row: `  sync        mean=   21.91ms  p50=...` (Python `_summarize`). */
export function summarize(label: string, timings: number[]): Stats {
  const sorted = [...timings].sort((a, b) => a - b);
  const p50 = median(sorted);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] as number;
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  console.log(
    `  ${label.padEnd(11)} mean=${f(mean)}ms  p50=${f(p50)}ms  p95=${f(p95)}ms  (n=${timings.length})`,
  );
  return { mean, p50, p95 };
}

/** The script entry point; resolves to the exit code. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      iterations: { type: "string", default: "50" },
      "mem-latency-ms": { type: "string", default: "250" },
    },
  });
  const iterations = Number.parseInt(values.iterations, 10);
  const memLatencyMs = Number(values["mem-latency-ms"]);

  console.log(`\n${"=".repeat(60)}`);
  console.log("  ⏱  Memory write-mode latency benchmark");
  console.log("=".repeat(60));
  console.log(
    `  iterations=${iterations}  simulated mem0 write latency=${pyFloatRepr(memLatencyMs)}ms\n`,
  );
  const sync = summarize("sync", await measure("sync", iterations, memLatencyMs));
  const bg = summarize("background", await measure("background", iterations, memLatencyMs));
  console.log("\n  latency removed from response path:");
  console.log(`    p50: ${f(sync.p50 - bg.p50)}ms     p95: ${f(sync.p95 - bg.p95)}ms`);
  console.log(`${"=".repeat(60)}\n`);
  return 0;
}

if (isMain(import.meta.url)) runMain(main);
