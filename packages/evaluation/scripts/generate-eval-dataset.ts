// Port of continuum/evaluation/generate_eval_dataset.py: evaluation dataset generator covering all
// 7 knowledge-base sources (irc, treasury_reg, tax_court, appellate, scotus, fed_claims, treaty).
//
// IRC and treasury_reg questions come from section titles; case law and treaty questions from
// case/treaty names. Every question calls the RAG API for a real answer and citations.
//
// Usage (Node only; needs docker and the TaxPilot RAG API):
// (after `pnpm build`; the root tsconfig has no src paths, so @shyftlabs/continuum-* load from dist)
//   pnpm --filter @shyftlabs/continuum-evaluation exec tsx --tsconfig ../../tsconfig.json scripts/generate-eval-dataset.ts [--run-eval]
//   ... generate-eval-dataset.ts --samples 5 --output my.json
//
// Outputs: scripts/eval-dataset/generated_cases.json, ragas_results.json, deepeval_results.json.
import "./env-defaults.js";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareCodePoints, pySlice, pyStr, pyStrip } from "@shyftlabs/continuum-core";
import { parseCsv } from "../src/scripts-shared/csv.js";
import { runDeepeval, runRagas, skipIfMissing } from "../src/scripts-shared/evaluate.js";
import { dockerPsql } from "../src/scripts-shared/psql.js";
import {
  _citationsToContext,
  callRagApi,
  RAG_DELAY_SECONDS,
  SPLITLINES,
} from "../src/scripts-shared/rag.js";
import { mulberry32, sample } from "../src/scripts-shared/random.js";
import { printSummary, saveCases, saveResults } from "../src/scripts-shared/report.js";
import { _requireKnownSourceType } from "../src/scripts-shared/source-types.js";
import {
  _cleanSectionLabel,
  type DatasetItem,
  makeExpectedOutput,
  makeQuestion,
  RANDOM_SEED,
} from "../src/scripts-shared/templates.js";
import { EvalCase } from "../src/types.js";

const OUTPUT_DIR = fileURLToPath(new URL("./eval-dataset/", import.meta.url));
const CSV_DIR = join(OUTPUT_DIR, "cornell-title-26");
const DEFAULT_SAMPLES_PER_SOURCE = 5;
// pgvector DB connection for sampling case law / treaty metadata. Read but unused: queries run via
// docker exec, as in Python.
export const DB_URL: string =
  process.env.DATABASE_URL ?? "postgresql://taxpilot:taxpilot_dev@localhost:5432/taxpilot";
const STYLE = { tagSource: false };
const sleep = (s: number): Promise<void> => new Promise((r) => setTimeout(r, s * 1000));
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// --- IRC: Cornell Title 26 CSVs -------------------------------------------------------------------

/** Sample IRC sections from the Cornell Title 26 subtitle CSVs. */
function loadIrcSections(csvDir: string, samplesPerSubtitle: number): DatasetItem[] {
  let csvFiles: string[] = [];
  try {
    csvFiles = readdirSync(csvDir)
      .filter((f) => f.startsWith("subtitle_") && f.endsWith(".csv"))
      .sort(compareCodePoints);
  } catch {
    // A missing directory globs to nothing in Python.
  }
  if (csvFiles.length === 0) {
    console.log(`  [WARN] No subtitle CSVs found in ${csvDir} — skipping IRC source`);
    return [];
  }
  console.log(`  Found ${csvFiles.length} subtitle CSV files.`);
  const sections: DatasetItem[] = [];
  for (const name of csvFiles) {
    const subtitleSections: DatasetItem[] = [];
    let subtitleName = "";
    for (const row of parseCsv(readFileSync(join(csvDir, name), "utf8"))) {
      const label = pyStrip(row.section_label ?? "");
      const sectionUrl = pyStrip(row.section_url ?? "");
      if (!subtitleName) subtitleName = pyStrip(row.subtitle_label ?? "");
      const [sectionNum, topic, title] = _cleanSectionLabel(label);
      if (!sectionNum) continue;
      subtitleSections.push({
        source_type: "irc",
        section_num: sectionNum,
        topic,
        title,
        section_url: sectionUrl,
        subtitle: subtitleName,
      });
    }
    const k = Math.min(samplesPerSubtitle, subtitleSections.length);
    const sampled = sample(mulberry32(RANDOM_SEED), subtitleSections, k);
    sections.push(...sampled);
    console.log(`    ${name}: ${subtitleSections.length} sections → sampled ${sampled.length}`);
  }
  return sections;
}

// --- Other sources: pgvector DB -------------------------------------------------------------------

/** Sample distinct (source_ref, section_title) pairs of a source type via docker exec psql. */
function loadChunksFromDb(sourceType: string, samples: number): DatasetItem[] {
  _requireKnownSourceType(sourceType);
  const sql = `SELECT DISTINCT source_ref, section_title FROM tax_law_chunks WHERE source_type = '${sourceType}' AND section_title IS NOT NULL AND section_title != '' ORDER BY source_ref;`;
  const rows: [string, string][] = [];
  try {
    const out = dockerPsql(["-t", "-A", "-F", "\t"], sql, 30);
    for (const raw of pyStrip(out).split(SPLITLINES)) {
      const line = pyStrip(raw);
      if (!line) continue;
      const tab = line.indexOf("\t");
      if (tab >= 0) rows.push([pyStrip(line.slice(0, tab)), pyStrip(line.slice(tab + 1))]);
    }
  } catch (e) {
    console.log(`  [WARN] docker exec query failed for ${sourceType}: ${errText(e)}`);
    return [];
  }
  if (rows.length === 0) {
    console.log(`  [WARN] No chunks found for source_type=${sourceType}`);
    return [];
  }
  const sampled = sample(mulberry32(RANDOM_SEED), rows, Math.min(samples, rows.length));
  console.log(`    ${sourceType}: ${rows.length} distinct entries → sampled ${sampled.length}`);
  return sampled.map(([sourceRef, title]) => ({
    source_type: sourceType,
    source_ref: sourceRef,
    title,
  }));
}

// --- Dataset generation ---------------------------------------------------------------------------

/** Call the RAG API for each item and build the EvalCase list. */
async function generateDataset(allItems: DatasetItem[]): Promise<EvalCase[]> {
  const cases: EvalCase[] = [];
  for (const [i, item] of allItems.entries()) {
    const question = makeQuestion(item, i);
    const pos = `[${i + 1}/${allItems.length}]`;
    console.log(`  ${pos} [${item.source_type}] ${pySlice(question, 0, 80)}...`);

    const t0 = performance.now();
    const result = await callRagApi(question);
    const elapsed = performance.now() - t0;
    if (i < allItems.length - 1) await sleep(RAG_DELAY_SECONDS);

    const context = _citationsToContext(result.citations);
    const metadata: Record<string, unknown> = {
      source_type: item.source_type,
      rag_latency_ms: Math.trunc(elapsed),
      has_context: context.length > 0,
      answer: result.answer,
    };
    if (item.source_type === "irc") {
      Object.assign(metadata, {
        section_num: item.section_num,
        section_url: item.section_url ?? "",
        subtitle: item.subtitle ?? "",
        topic: item.topic,
      });
    } else {
      Object.assign(metadata, { source_ref: item.source_ref ?? "", title: item.title });
    }
    cases.push(
      new EvalCase({
        input_text: question,
        expected_output: makeExpectedOutput(item),
        context,
        metadata,
      }),
    );
  }
  return cases;
}

// --- Main ------------------------------------------------------------------------------------------

async function main(samplesPerSource: number, outputPath: string, runEval: boolean): Promise<void> {
  console.log("=== Evaluation Dataset Generator (Multi-Source) ===\n");
  const allItems: DatasetItem[] = [];

  console.log("Step 1: Loading IRC sections from Cornell Title 26 CSVs...");
  const ircItems = loadIrcSections(CSV_DIR, samplesPerSource);
  allItems.push(...ircItems);
  console.log(`  IRC total: ${ircItems.length} items\n`);

  const otherSources = ["treasury_reg", "tax_court", "appellate", "scotus", "fed_claims", "treaty"];
  console.log("Step 2: Loading other sources from pgvector DB...");
  for (const st of otherSources) allItems.push(...loadChunksFromDb(st, samplesPerSource));
  console.log(`\n  Total items across all sources: ${allItems.length}\n`);

  console.log("Step 3: Calling RAG API for each question...");
  const cases = await generateDataset(allItems);
  console.log(`\nGenerated ${cases.length} EvalCases.`);

  const counts = new Map<string, number>();
  for (const c of cases) {
    const st = pyStr(c.metadata.source_type ?? null);
    counts.set(st, (counts.get(st) ?? 0) + 1);
  }
  for (const [st, n] of [...counts].sort(([a], [b]) => compareCodePoints(a, b))) {
    console.log(`  ${st.padEnd(20)} ${n} cases`);
  }

  saveCases(cases, outputPath);
  if (!runEval) {
    console.log("\nDone. Use --run-eval to run RAGAS and DeepEval scoring.");
    return;
  }

  const dir = dirname(outputPath);
  console.log("\nStep 4: Running RAGAS evaluation...");
  const ragas = await skipIfMissing("RAGAS", () =>
    runRagas(cases, ["faithfulness", "answer_relevancy", "context_precision"], STYLE),
  );
  if (ragas) {
    printSummary(ragas, "RAGAS", 16);
    saveResults(ragas, join(dir, "ragas_results.json"));
  }
  console.log("\nStep 5: Running DeepEval evaluation...");
  const deepeval = await skipIfMissing("DeepEval", () => runDeepeval(cases, STYLE));
  if (deepeval) {
    printSummary(deepeval, "DeepEval", 16);
    saveResults(deepeval, join(dir, "deepeval_results.json"));
  }
  console.log("\n=== Done ===");
}

const USAGE =
  "usage: generate-eval-dataset.ts [-h] [--samples SAMPLES] [--output OUTPUT] [--run-eval]";
const HELP = `${USAGE}

Generate multi-source evaluation dataset

options:
  -h, --help         show this help message and exit
  --samples SAMPLES  Items to sample per source (default: ${DEFAULT_SAMPLES_PER_SOURCE}). For IRC this is per
                     subtitle CSV (11 subtitles × samples).
  --output OUTPUT    Output path for generated EvalCase JSON
  --run-eval         Run RAGAS and DeepEval after generating the dataset`;

function fail(message: string): never {
  console.error(`${USAGE}\ngenerate-eval-dataset.ts: error: ${message}`);
  process.exit(2);
}

let args: { samples: string; output: string; "run-eval": boolean; help: boolean };
try {
  args = parseArgs({
    options: {
      samples: { type: "string", default: String(DEFAULT_SAMPLES_PER_SOURCE) },
      output: { type: "string", default: join(OUTPUT_DIR, "generated_cases.json") },
      "run-eval": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  }).values as typeof args;
} catch (e) {
  fail(errText(e));
}
if (args.help) {
  console.log(HELP);
} else {
  const samples = pyStrip(args.samples);
  if (!/^[+-]?\d+$/.test(samples)) fail(`argument --samples: invalid int value: '${args.samples}'`);
  await main(Number.parseInt(samples, 10), args.output, args["run-eval"]);
}
