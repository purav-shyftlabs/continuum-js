// Port of scripts/check_structured_output.py: live-provider acceptance check for structured output,
// run by hand before a release (not CI). It calls OpenAI, Anthropic and Gemini with the docs example
// and checks both runner.run() and runner.runStream(). A model without an API key is SKIPPED.
//   node scripts/check-structured-output.ts [models...]
// TS difference: a structured output is a plain object, so "is a Review" means "parses as Review".
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  BaseAgent,
  EventType,
  generateRunId,
  RunContext,
  RunnerConfig,
} from "@shyftlabs/continuum-agent";
import { pyFloatRepr, pyRepr, pySlice, pyStr, resetSettings } from "@shyftlabs/continuum-core";
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
// Python's `import continuum` wires these up: the global container and the built-in providers.
import "@shyftlabs/continuum-llm-anthropic/register";
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-runtime";
import { z } from "zod";
import { isMain, loadEnv, runMain } from "./_lib/load-env.ts";

/** The docs example schema (Python `class Review(BaseModel)`). */
export const Review = z.object({ sentiment: z.string(), score: z.number(), summary: z.string() });
type ReviewT = z.infer<typeof Review>;

export const PROMPT = "The hotel was fantastic but expensive.";
export const INSTRUCTIONS = "Analyze the review and return structured output.";
/** One model per provider, to expose cross-provider differences. */
export const DEFAULT_MODELS = [
  "gpt-4o-mini",
  "claude-haiku-4-5-20251001",
  "gemini/gemini-2.5-flash",
];
const GATEWAY_VARS = [
  "SMART_GATEWAY_URL",
  "SMART_GATEWAY_API_KEY",
  "SMART_GATEWAY_DEFAULT_MODE",
  "EMBEDDER_API_BASE",
  "EMBEDDER_API_KEY",
];

/** The runner surface this check uses, so it can be exercised with a stub. */
export type Runner = Pick<AgentRunner, "run" | "runStream">;
type Result = [model: string, nsOk: boolean, sOk: boolean, skip: string | null];

/** Load `.env` with override and drop stale gateway exports it does not define (direct calls only). */
export function setupEnv(): void {
  const fileEnv = loadEnv(undefined, true);
  for (const name of GATEWAY_VARS) {
    if (!(name in fileEnv) && process.env[name] !== undefined) {
      console.log(`  [setup] dropping stale shell export ${name} (not set in .env)`);
      delete process.env[name];
    }
  }
  // ESM imports are hoisted, so `settings` was built before this ran: re-read the cleaned env.
  resetSettings();
}

function makeAgent(model: string): BaseAgent {
  // Only output_schema is set: bug #1 was that parsing used to require enable_json_mode.
  return new BaseAgent({
    name: "reviewer",
    instructions: INSTRUCTIONS,
    model,
    outputSchema: defineOutputSchema("Review", Review),
    memoryConfig: new AgentMemoryConfig({ searchMemories: false, storeMemories: false }),
    config: new AgentConfig({ logToSession: false, inputSanitization: false }),
  });
}

const asReview = (obj: unknown): ReviewT | null => {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
  const parsed = Review.safeParse(obj);
  return parsed.success ? parsed.data : null;
};

/** Python `type(obj).__name__` for JSON-like values. */
const typeName = (v: unknown): string =>
  typeof v === "string"
    ? "str"
    : typeof v === "boolean"
      ? "bool"
      : typeof v === "number"
        ? Number.isInteger(v)
          ? "int"
          : "float"
        : Array.isArray(v)
          ? "list"
          : "dict";

export function verdict(label: string, ok: boolean, detail: string): string {
  return `    ${ok ? "✅ PASS" : "❌ FAIL"}  ${label.padEnd(14)} ${detail}`;
}

export function describe(obj: unknown): string {
  if (obj === null || obj === undefined) return "structured_output = None";
  const r = asReview(obj);
  if (r) {
    return `Review(sentiment=${pyRepr(r.sentiment)}, score=${pyFloatRepr(r.score)}, summary=${pyRepr(pySlice(r.summary, 0, 40))})`;
  }
  return `${typeName(obj)} (NOT a Review!) -> ${pyRepr(obj)}`;
}

/** Doc path: runner.run() should return a populated Review. */
async function checkNonStreaming(runner: Runner, model: string): Promise<boolean> {
  const ctx = new RunContext({ runId: generateRunId(), sessionId: null });
  const resp = await runner.run(makeAgent(model), PROMPT, { context: ctx });
  const so = resp.structuredOutput;
  console.log(`    raw content : ${pyRepr(pySlice(resp.content || "", 0, 80))}`);
  console.log(`    parsed      : ${describe(so)}`);
  const review = asReview(so);
  return review !== null && typeof review.score === "number";
}

/** Streaming path: the final event carries the structured output as a dict, re-validated here. */
async function checkStreaming(runner: Runner, model: string): Promise<boolean> {
  let streamed = "";
  let structured: unknown = null;
  for await (const event of runner.runStream(makeAgent(model), PROMPT)) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === EventType.CONTENT_DELTA) streamed += (data.delta as string) || "";
    for (const key of ["structured_output", "structured", "parsed"]) {
      if (data[key] !== null && data[key] !== undefined) structured = data[key];
    }
  }
  console.log(`    streamed    : ${pyRepr(pySlice(streamed, 0, 80))}`);
  console.log(`    parsed      : ${describe(structured)}`);
  return asReview(structured) !== null;
}

const errName = (e: unknown): string => (e instanceof Error ? e.name : typeName(e));

/** Check one model: [model, run() ok, runStream() ok, skip reason]. */
export async function runForModel(model: string, makeRunner: () => Runner): Promise<Result> {
  const rule = "─".repeat(70);
  console.log(`\n${rule}\n  MODEL: ${model}\n${rule}`);
  const runner = makeRunner();
  let nsOk: boolean;
  try {
    console.log("  [non-streaming]  runner.run()");
    nsOk = await checkNonStreaming(runner, model);
    console.log(verdict("run()", nsOk, "structured_output populated as Review"));
  } catch (e) {
    const msg = pyStr(e);
    if (msg.toLowerCase().includes("api") && msg.toLowerCase().includes("key")) {
      console.log(`    ⏭️  SKIPPED — no API key for this provider (${pySlice(msg, 0, 60)})`);
      return [model, false, false, "no api key"];
    }
    console.log(`    ❌ ERROR — ${errName(e)}: ${pySlice(msg, 0, 120)}`);
    return [model, false, false, `error: ${errName(e)}`];
  }
  let sOk = false;
  try {
    console.log("  [streaming]      runner.run_stream()");
    sOk = await checkStreaming(runner, model);
    console.log(verdict("run_stream()", sOk, "structured object exposed in stream"));
  } catch (e) {
    console.log(`    ❌ ERROR — ${errName(e)}: ${pySlice(pyStr(e), 0, 120)}`);
  }
  return [model, nsOk, sOk, null];
}

const realRunner = (): Runner =>
  new AgentRunner({ config: new RunnerConfig({ persistState: false, defaultMaxTurns: 3 }) });

/** The script entry point; resolves to the exit code (1 on any real failure). */
export async function main(
  argv: string[] = process.argv.slice(2),
  makeRunner: () => Runner = realRunner,
): Promise<number> {
  const models = argv.length > 0 ? argv : DEFAULT_MODELS;
  const bar = "=".repeat(70);
  console.log(`${bar}\n  STRUCTURED OUTPUT — live-provider acceptance (docs example)\n${bar}`);
  console.log(`  prompt : ${pyRepr(PROMPT)}`);
  console.log("  schema : Review(sentiment: str, score: float, summary: str)");
  console.log(`  models : ${models.join(", ")}`);

  const results: Result[] = [];
  for (const m of models) results.push(await runForModel(m, makeRunner));

  console.log(`\n${bar}\n  SUMMARY\n${bar}`);
  console.log(`  ${"model".padEnd(28)} ${"run()".padEnd(10)} ${"run_stream()".padEnd(14)}`);
  let anyFailed = false;
  const mark = (ok: boolean): string => (ok ? "✅" : "❌").padEnd(10);
  for (const [model, nsOk, sOk, skip] of results) {
    if (skip) {
      console.log(
        `  ${model.padEnd(28)} ${"SKIPPED".padEnd(10)} ${"SKIPPED".padEnd(14)} (${skip})`,
      );
    } else {
      console.log(`  ${model.padEnd(28)} ${mark(nsOk)} ${(sOk ? "✅" : "❌").padEnd(14)}`);
      if (!(nsOk && sOk)) anyFailed = true;
    }
  }
  console.log();
  console.log("  Legend: ✅ = structured_output is a populated Review");
  console.log("          ❌ = None or wrong shape (the reported bug)");
  return anyFailed ? 1 : 0;
}

if (isMain(import.meta.url)) {
  setupEnv();
  runMain(main);
}
