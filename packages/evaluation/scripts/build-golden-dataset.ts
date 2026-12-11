// Port of continuum/evaluation/build_golden_dataset.py: golden dataset builder for RAG evaluation.
//
// 1. Sample N distinct documents (source_ref) per source type from pgvector.
// 2. Fetch all chunks for each document and concatenate them into the document text.
// 3. Send the document context to gpt-4o-mini: one question whose answer is fully contained in a
//    single chunk.
// 4. Call the RAG API with the question: retrieved answer + citations.
// 5. Build an EvalCase with real ground truth (expected_output from the chunk text).
//
// Usage (Node only; needs docker, OPENAI_API_KEY and the TaxPilot RAG API):
// (after `pnpm build`; the root tsconfig has no src paths, so @shyftlabs/continuum-* load from dist)
//   pnpm --filter @shyftlabs/continuum-evaluation exec tsx --tsconfig ../../tsconfig.json scripts/build-golden-dataset.ts [--run-eval]
//   ... build-golden-dataset.ts --output golden_cases.json
//   ... build-golden-dataset.ts --eval-only eval-dataset/golden_cases.json
//
// Outputs: scripts/eval-dataset/golden_cases.json, golden_ragas.json and golden_deepeval.json.
import "./env-defaults.js";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareCodePoints, isPlainObject, pySlice, pyStrip } from "@shyftlabs/continuum-core";
import { parseCsv } from "../src/scripts-shared/csv.js";
import { runDeepeval, runRagas, skipIfMissing } from "../src/scripts-shared/evaluate.js";
import { buildDocContext, type ChunkRow, MAX_CHUNK_CHARS } from "../src/scripts-shared/golden.js";
import { dockerPsql } from "../src/scripts-shared/psql.js";
import { _citationsToContext, callRagApi, RAG_DELAY_SECONDS } from "../src/scripts-shared/rag.js";
import { mulberry32, sample } from "../src/scripts-shared/random.js";
import { printSummary, saveCases, saveResults } from "../src/scripts-shared/report.js";
import { _requireKnownSourceType, SAMPLE_TARGETS } from "../src/scripts-shared/source-types.js";
import { RANDOM_SEED } from "../src/scripts-shared/templates.js";
import { EvalCase } from "../src/types.js";

const OUTPUT_DIR = fileURLToPath(new URL("./eval-dataset/", import.meta.url));
const PARTIAL_SAVE_PATH = join(OUTPUT_DIR, "golden_cases_partial.json");
const STYLE = { tagSource: true };
const sleep = (s: number): Promise<void> => new Promise((r) => setTimeout(r, s * 1000));

// --- pgvector queries via docker exec ----------------------------------------------------------

/** Run SQL via docker exec taxpilot_postgres; return the CSV rows as dicts. */
function _psql(sql: string, timeout = 60): ChunkRow[] {
  try {
    return parseCsv(dockerPsql(["--csv"], sql, timeout));
  } catch (e) {
    if (e instanceof Error && !("code" in e)) throw new Error(`psql error: ${e.message}`);
    throw e;
  }
}

/** Randomly sampled distinct source_refs for a source type. */
function getSourceRefs(sourceType: string, limit: number): string[] {
  _requireKnownSourceType(sourceType);
  const rows = _psql(
    `SELECT DISTINCT source_ref FROM tax_law_chunks WHERE source_type = '${sourceType}' ORDER BY source_ref;`,
  );
  const allRefs = rows.map((r) => r.source_ref as string);
  return sample(mulberry32(RANDOM_SEED), allRefs, Math.min(limit, allRefs.length));
}

/** All chunks of the given source_refs: source_ref → chunk rows sorted by chunk_index. */
function getChunksForRefs(sourceType: string, sourceRefs: string[]): Map<string, ChunkRow[]> {
  if (sourceRefs.length === 0) return new Map();
  _requireKnownSourceType(sourceType);
  // source_refs come from the DB; single quotes are doubled regardless before building the list.
  const inClause = sourceRefs.map((ref) => `'${ref.replaceAll("'", "''")}'`).join(", ");
  const rows = _psql(
    `SELECT id, source_ref, section_title, chunk_index, left(content, ${MAX_CHUNK_CHARS}) AS content FROM tax_law_chunks WHERE source_type = '${sourceType}' AND source_ref IN (${inClause}) ORDER BY source_ref, chunk_index::int;`,
    120,
  );
  const docs = new Map<string, ChunkRow[]>();
  for (const row of rows) {
    const ref = row.source_ref as string;
    docs.set(ref, [...(docs.get(ref) ?? []), row]);
  }
  return docs;
}

// --- Q&A generation from the document context --------------------------------------------------

interface ChatClient {
  chat: {
    completions: {
      create(
        body: Record<string, unknown>,
        options: { timeout: number },
      ): Promise<{ choices: { message: { content: string | null } }[] }>;
    };
  };
}
let openaiClient: ChatClient | null = null;

async function getOpenaiClient(): Promise<ChatClient> {
  if (openaiClient === null) {
    const apiKey = process.env.OPENAI_API_KEY ?? "";
    if (!apiKey) throw new Error("OPENAI_API_KEY not set");
    const { default: OpenAI } = await import("openai");
    openaiClient = new OpenAI({ apiKey }) as unknown as ChatClient;
  }
  return openaiClient;
}

const SOURCE_HINTS: Record<string, string> = {
  irc: "tax law rules, thresholds, definitions, or eligibility requirements",
  treasury_reg: "regulatory requirements, compliance rules, or defined terms",
  tax_court: "the court's holding, the tax issue decided, or the legal reasoning",
  appellate: "the court's ruling, the legal standard applied, or the outcome",
  scotus: "the Supreme Court's holding or the legal principle established",
  fed_claims: "the court's decision or the legal basis for the ruling",
  treaty: "withholding rates, residency rules, or double taxation relief provisions",
};

interface QA {
  question: string;
  answer: string;
  answer_chunk_index: number;
  answer_chunk_id: string | null | undefined;
  answer_chunk_content: string | null | undefined;
}

/** One (question, answer, chunk) triple from gpt-4o-mini, or null when generation failed. */
async function generateQaFromDocument(
  sourceType: string,
  sourceRef: string,
  sectionTitle: string,
  chunks: ChunkRow[],
  temperature = 0.3,
): Promise<QA | null> {
  const [docContext, includedChunks] = buildDocContext(chunks);
  if (!pyStrip(docContext)) return null;
  const hint = SOURCE_HINTS[sourceType] ?? "the key legal or factual content";
  const prompt = `You are building an evaluation dataset for a tax law RAG (retrieval-augmented generation) system.

Below are text chunks from a single document: "${sectionTitle}" (source: ${sourceType}).

Your task: generate ONE specific factual question about ${hint} in this document.

Rules:
1. The answer must be FULLY contained within a SINGLE chunk shown below — do not combine information across chunks.
2. The answer must be specific: a number, threshold, name, legal standard, or explicit rule — NOT generic.
3. The question should reflect the document topic but be answerable from one chunk.
4. Do not ask about things not present in the text.

Document chunks:
${docContext}

Respond ONLY with valid JSON (no markdown, no explanation):
{
  "question": "...",
  "answer": "...",
  "answer_chunk_index": <integer — the CHUNK index number whose text contains the answer>
}`;
  try {
    const client = await getOpenaiClient();
    const response = await client.chat.completions.create(
      {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature,
        response_format: { type: "json_object" },
      },
      { timeout: 30_000 },
    );
    const raw = response.choices[0]?.message.content;
    if (raw === null || raw === undefined) return null;
    const data: unknown = JSON.parse(raw);
    if (!isPlainObject(data)) throw new TypeError("response is not a JSON object");
    const question = pyStrip(String(data.question ?? ""));
    const answer = pyStrip(String(data.answer ?? ""));
    const answerChunkIndex = Math.trunc(Number(data.answer_chunk_index ?? 0));
    if (Number.isNaN(answerChunkIndex)) throw new TypeError("answer_chunk_index is not an int");
    if (!question || !answer) return null;
    const answerChunk =
      includedChunks.find((c) => String(c.chunk_index) === String(answerChunkIndex)) ??
      includedChunks[0]; // fallback to the first chunk
    return {
      question,
      answer,
      answer_chunk_index: answerChunkIndex,
      answer_chunk_id: answerChunk?.id,
      answer_chunk_content: answerChunk?.content,
    };
  } catch (e) {
    console.log(`    [WARN] GPT-4o-mini failed for '${sourceRef}': ${(e as Error).message}`);
    return null;
  }
}

// --- Main ------------------------------------------------------------------------------------------

async function evaluate(cases: EvalCase[], dir: string, first: string): Promise<void> {
  console.log(first);
  const ragas = await skipIfMissing("RAGAS", () =>
    runRagas(
      cases,
      ["faithfulness", "answer_relevancy", "context_precision", "context_recall"],
      STYLE,
    ),
  );
  if (ragas) {
    printSummary(ragas, "RAGAS");
    saveResults(ragas, join(dir, "golden_ragas.json"));
  }
  console.log("\nRunning DeepEval evaluation...");
  const deepeval = await skipIfMissing("DeepEval", () => runDeepeval(cases, STYLE));
  if (deepeval) {
    printSummary(deepeval, "DeepEval");
    saveResults(deepeval, join(dir, "golden_deepeval.json"));
  }
  console.log("\n=== Done ===");
}

async function main(outputPath: string, runEval: boolean): Promise<void> {
  const total = Object.values(SAMPLE_TARGETS).reduce((a, b) => a + b, 0);
  console.log("=== Golden Dataset Builder ===\n");
  console.log("Targets per source type:");
  for (const [st, n] of Object.entries(SAMPLE_TARGETS)) console.log(`  ${st.padEnd(15)} ${n}`);
  console.log(`  ${"TOTAL".padEnd(15)} ${total}\n`);

  const cases: EvalCase[] = [];
  let caseNum = 0;
  for (const [sourceType, target] of Object.entries(SAMPLE_TARGETS)) {
    console.log(`\n── ${sourceType.toUpperCase()} (target: ${target}) ──`);
    console.log(`  Sampling ${target} documents...`);
    const sourceRefs = getSourceRefs(sourceType, target);
    console.log(`  Sampled ${sourceRefs.length} source_refs`);

    console.log("  Fetching chunks from pgvector...");
    const docs = getChunksForRefs(sourceType, sourceRefs);
    const nChunks = [...docs.values()].reduce((a, v) => a + v.length, 0);
    console.log(`  Fetched ${nChunks} chunks across ${docs.size} docs`);

    for (const [i, sourceRef] of sourceRefs.entries()) {
      const chunks = docs.get(sourceRef) ?? [];
      const pos = `[${i + 1}/${sourceRefs.length}]`;
      if (chunks.length === 0) {
        console.log(`    ${pos} SKIP — no chunks for '${sourceRef}'`);
        continue;
      }
      const first = chunks[0] as ChunkRow;
      const sectionTitle = Object.hasOwn(first, "section_title")
        ? (first.section_title as string)
        : sourceRef;
      caseNum += 1;
      console.log(`    ${pos} ${pySlice(sourceRef, 0, 60)} (${chunks.length} chunks)...`);

      const qa = await generateQaFromDocument(sourceType, sourceRef, sectionTitle, chunks);
      if (!qa) {
        console.log("      SKIP — Q&A generation failed");
        caseNum -= 1;
        continue;
      }
      console.log(`      Q: ${pySlice(qa.question, 0, 70)}...`);
      console.log(`      A: ${pySlice(qa.answer, 0, 70)}...`);

      const t0 = performance.now();
      const rag = await callRagApi(qa.question);
      const elapsed = performance.now() - t0;
      if (caseNum < total) await sleep(RAG_DELAY_SECONDS);

      const context = _citationsToContext(rag.citations);
      const retrievalHit = (rag.citations as Record<string, unknown>[]).some(
        (c) => c.chunk_id === qa.answer_chunk_id,
      );
      cases.push(
        new EvalCase({
          input_text: qa.question,
          expected_output: qa.answer, // real ground truth from the chunk
          context, // what RAG actually retrieved
          metadata: {
            source_type: sourceType,
            source_ref: sourceRef,
            section_title: sectionTitle,
            ground_truth_chunk_id: qa.answer_chunk_id,
            ground_truth_chunk_index: qa.answer_chunk_index,
            ground_truth_context: qa.answer_chunk_content,
            retrieval_hit: retrievalHit,
            rag_latency_ms: Math.trunc(elapsed),
            has_context: context.length > 0,
            answer: rag.answer,
          },
        }),
      );
      if (cases.length % 20 === 0) {
        saveCases(cases, PARTIAL_SAVE_PATH);
        console.log(`      [checkpoint] ${cases.length} cases saved so far`);
      }
    }
  }

  console.log(`\n${"─".repeat(50)}`);
  console.log(`Generated ${cases.length} golden EvalCases total.`);
  const counts = new Map<string, number>();
  for (const c of cases) {
    const st = String(c.metadata.source_type ?? "unknown");
    counts.set(st, (counts.get(st) ?? 0) + 1);
  }
  for (const [st, n] of [...counts].sort(([a], [b]) => compareCodePoints(a, b))) {
    console.log(`  ${st.padEnd(20)} ${n} cases`);
  }

  saveCases(cases, outputPath);
  if (existsSync(PARTIAL_SAVE_PATH)) unlinkSync(PARTIAL_SAVE_PATH);

  if (!runEval) {
    console.log("\nDone. Use --run-eval to run RAGAS and DeepEval scoring.");
    return;
  }
  await evaluate(cases, dirname(outputPath), "\nRunning RAGAS evaluation...");
}

/** Load an existing golden_cases.json and run RAGAS + DeepEval without regenerating. */
async function evalOnly(casesPath: string): Promise<void> {
  console.log("=== Golden Dataset Evaluator ===\n");
  console.log(`Loading cases from ${casesPath}...`);
  const raw = JSON.parse(readFileSync(casesPath, "utf8")) as unknown[];
  const cases = raw.map((c) => EvalCase.fromDict(c));
  console.log(`Loaded ${cases.length} EvalCases.\n`);
  await evaluate(cases, dirname(casesPath), "Running RAGAS evaluation...");
}

const USAGE =
  "usage: build-golden-dataset.ts [-h] [--output OUTPUT] [--run-eval] [--eval-only CASES_JSON]";
const HELP = `${USAGE}

Build golden evaluation dataset

options:
  -h, --help            show this help message and exit
  --output OUTPUT       Output path for golden EvalCase JSON
  --run-eval            Run RAGAS and DeepEval after generating the dataset
  --eval-only CASES_JSON
                        Skip generation; load existing cases JSON and run RAGAS + DeepEval only`;

let args: { output: string; "run-eval": boolean; "eval-only"?: string; help: boolean };
try {
  args = parseArgs({
    options: {
      output: { type: "string", default: join(OUTPUT_DIR, "golden_cases.json") },
      "run-eval": { type: "boolean", default: false },
      "eval-only": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  }).values as typeof args;
} catch (e) {
  console.error(`${USAGE}\nbuild-golden-dataset.ts: error: ${(e as Error).message}`);
  process.exit(2);
}
if (args.help) {
  console.log(HELP);
} else if (args["eval-only"]) {
  await evalOnly(args["eval-only"]);
} else {
  await main(args.output, args["run-eval"]);
}
