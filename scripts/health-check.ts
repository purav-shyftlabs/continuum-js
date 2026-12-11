// Port of scripts/health_check.py: verifies every SDK dependency through the global health checker.
//   node scripts/health-check.ts [-s SERVICE] [-t TIMEOUT] [-j] [-v] [-q]
// Exit 0 when healthy or degraded, 1 when unhealthy, timed out or failed, 2 on a usage error.
import { parseArgs } from "node:util";
import { pyFixed, pyFloatRepr, pyJsonDumps, pyStr } from "@shyftlabs/continuum-core";
import { getHealthChecker, TimeoutError, withTimeout } from "@shyftlabs/continuum-runtime";
import { isMain, loadEnv, runMain } from "./_lib/load-env.ts";

type Check = {
  name: string;
  status: string;
  message: string;
  latency_ms?: number;
  details?: Record<string, unknown>;
};
type Result = { status: string; total_latency_ms?: number; checks?: Record<string, Check> };

export const SERVICES = ["redis", "vector_store", "qdrant", "milvus", "langfuse", "llm"];

const ICONS: Record<string, string> = {
  healthy: "✅",
  unhealthy: "❌",
  degraded: "⚠️",
  unknown: "❓",
};
const icon = (status: string): string => ICONS[status] ?? "❓";

const RECOMMENDATIONS: Record<string, string[]> = {
  redis: [
    "  • Check if Redis is running: docker ps | grep redis",
    "  • Verify SESSION_REDIS_HOST and SESSION_REDIS_PORT in .env",
    "  • Test connection: redis-cli -h <host> -p <port> ping",
  ],
  qdrant: [
    "  • Check if Qdrant is running: docker ps | grep qdrant",
    "  • Verify QDRANT_HOST and QDRANT_PORT in .env",
    "  • Test connection: curl http://<host>:<port>/collections",
  ],
  langfuse: [
    "  • Verify LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY in .env",
    "  • Check LANGFUSE_HOST points to correct server",
    "  • Test API keys at https://cloud.langfuse.com",
  ],
  llm: [
    "  • Verify at least one API key is set (OPENAI_API_KEY, etc.)",
    "  • Check DEFAULT_LLM_MODEL matches your provider",
    "  • Test API key with provider's dashboard",
  ],
};

const USAGE =
  "usage: health-check.ts [-h] [-s {redis,vector_store,qdrant,milvus,langfuse,llm}] [-t TIMEOUT] [-j] [-v] [-q]";

const p2 = (n: number, w = 2): string => String(n).padStart(w, "0");
const localDate = (d: Date): string =>
  `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const localTime = (d: Date): string =>
  `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
/** Python `datetime.now().isoformat()` (naive local time). */
function localIso(d = new Date()): string {
  const ms = d.getMilliseconds();
  return `${localDate(d)}T${localTime(d)}${ms ? `.${p2(ms * 1000, 6)}` : ""}`;
}

function printCheckResult(check: Check, verbose: boolean): void {
  const latency = pyFixed(check.latency_ms ?? 0, 1).padStart(7);
  console.log(
    `  ${icon(check.status)} ${check.name.toUpperCase().padEnd(12)} │ ${check.status.toUpperCase().padEnd(10)} │ ${latency}ms │ ${check.message}`,
  );
  if (verbose && check.details && Object.keys(check.details).length > 0) {
    for (const [key, value] of Object.entries(check.details)) {
      if (key !== "enabled" && key !== "configured") console.log(`     └─ ${key}: ${pyStr(value)}`);
    }
  }
}

/** Run the health checks: one service (bounded by `timeout` seconds) or all of them. */
export async function runHealthCheck(
  timeout = 10.0,
  service: string | null = null,
): Promise<Result> {
  const checker = getHealthChecker();
  if (!service) return (await checker.checkAll(timeout)).toDict() as Result;
  const methods: Record<string, () => ReturnType<typeof checker.checkLlm>> = {
    redis: () => checker.checkRedis(),
    vector_store: () => checker.checkVectorStore(),
    qdrant: () => checker.checkQdrant(),
    milvus: () => checker.checkMilvus(),
    langfuse: () => checker.checkLangfuse(),
    llm: () => checker.checkLlm(),
  };
  const fn = methods[service.toLowerCase()];
  if (!fn) {
    console.log(`Unknown service: ${service}`);
    console.log(`Available services: ${Object.keys(methods).join(", ")}`);
    throw Object.assign(new Error("unknown service"), { exitCode: 1 });
  }
  const result = await withTimeout(fn(), timeout * 1000);
  return {
    status: result.status,
    total_latency_ms: result.latencyMs,
    checked_at: localIso(),
    checks: { [result.name]: result.toDict() as Check },
  } as Result;
}

function printTable(result: Result, verbose: boolean): void {
  console.log(`\n${"=".repeat(60)}`);
  console.log("  🏥 Orchestrator SDK Health Check");
  console.log(`${"=".repeat(60)}\n`);
  const now = new Date();
  console.log(`  Status: ${icon(result.status)} ${result.status.toUpperCase()}`);
  console.log(`  Time:   ${localDate(now)} ${localTime(now)}`);
  console.log(`  Latency: ${pyFixed(result.total_latency_ms ?? 0, 1)}ms total`);
  console.log();
  const rule = `  ${"-".repeat(56)}`;
  console.log(rule);
  console.log(
    `  ${"SERVICE".padEnd(14)} │ ${"STATUS".padEnd(10)} │ ${"LATENCY".padStart(9)} │ MESSAGE`,
  );
  console.log(rule);
  const checks = result.checks ?? {};
  for (const check of Object.values(checks)) printCheckResult(check, verbose);
  console.log(rule);
  console.log();
  const count = (s: string): number => Object.values(checks).filter((c) => c.status === s).length;
  const unhealthy = count("unhealthy");
  console.log(
    `  Summary: ${count("healthy")} healthy, ${count("degraded")} degraded, ${unhealthy} unhealthy`,
  );
  console.log();
  if (unhealthy > 0) {
    console.log("  💡 Recommendations:");
    for (const [name, check] of Object.entries(checks)) {
      const recs = RECOMMENDATIONS[name];
      if (check.status !== "unhealthy" || !recs) continue;
      console.log(`\n  ${name.toUpperCase()}:`);
      for (const rec of recs) console.log(rec);
    }
    console.log();
  }
}

/** The script entry point; resolves to the exit code. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let values: {
    service?: string;
    timeout?: string;
    json?: boolean;
    verbose?: boolean;
    quiet?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        service: { type: "string", short: "s" },
        timeout: { type: "string", short: "t", default: "10.0" },
        json: { type: "boolean", short: "j" },
        verbose: { type: "boolean", short: "v" },
        quiet: { type: "boolean", short: "q" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (e) {
    console.error(`${USAGE}\nhealth-check.ts: error: ${(e as Error).message}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const timeout = Number(values.timeout);
  // argparse validates choices and the float before running anything.
  const bad =
    values.service !== undefined && !SERVICES.includes(values.service)
      ? `argument -s/--service: invalid choice: '${values.service}' (choose from ${SERVICES.join(", ")})`
      : Number.isNaN(timeout) || values.timeout?.trim() === ""
        ? `argument -t/--timeout: invalid float value: '${values.timeout}'`
        : null;
  if (bad) {
    console.error(`${USAGE}\nhealth-check.ts: error: ${bad}`);
    return 2;
  }

  let result: Result;
  try {
    result = await runHealthCheck(timeout, values.service ?? null);
  } catch (e) {
    const code = (e as { exitCode?: number }).exitCode;
    if (code !== undefined) return code;
    const timedOut = e instanceof TimeoutError;
    const error = timedOut ? "Health check timed out" : pyStr(e);
    if (values.json) console.log(pyJsonDumps({ status: "unhealthy", error }));
    else if (timedOut) console.log(`❌ Health check timed out after ${pyFloatRepr(timeout)}s`);
    else console.log(`❌ Health check failed: ${error}`);
    return 1;
  }

  if (values.json) console.log(pyJsonDumps(result, { indent: 2 }));
  else if (!values.quiet) printTable(result, values.verbose ?? false);

  if (result.status === "healthy" || result.status === "degraded") {
    if (!values.quiet) {
      console.log(
        result.status === "healthy"
          ? "  ✅ All checks passed!\n"
          : "  ⚠️  Some services degraded (non-critical)\n",
      );
    }
    return 0;
  }
  if (!values.quiet) console.log("  ❌ Health check failed!\n");
  return 1;
}

if (isMain(import.meta.url)) {
  loadEnv();
  runMain(main);
}
