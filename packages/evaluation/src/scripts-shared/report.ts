// Save and summary helpers shared by both dataset scripts (save_cases, save_results, print_summary).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compareCodePoints, pyFixed, pyLen, pyStr } from "@shyftlabs/continuum-core";
import { pyFsum } from "../py.js";
import type { EvalCase, EvalResult } from "../types.js";

/** `f"{s:<n}"`: left-justify by code points. */
export const ljust = (s: string, n: number): string => s + " ".repeat(Math.max(0, n - pyLen(s)));

/** Write a JSON array (indent 2) to path, creating the parent directory. */
function writeJson(path: string, data: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
}

/** Save EvalCases as a JSON array and print `Saved N EvalCases → path`. */
export function saveCases(cases: EvalCase[], path: string): void {
  writeJson(
    path,
    cases.map((c) => c.toDict()),
  );
  console.log(`Saved ${cases.length} EvalCases → ${path}`);
}

/** Save EvalResults as a JSON array and print `Saved N EvalResults → path`. */
export function saveResults(results: EvalResult[], path: string): void {
  writeJson(
    path,
    results.map((r) => r.toDict()),
  );
  console.log(`Saved ${results.length} EvalResults → ${path}`);
}

const avg = (xs: number[]): string => pyFixed(pyFsum(xs) / xs.length, 3);

/**
 * Print pass count, average score, and per-source and per-criterion breakdowns. `labelWidth` is
 * the width of the "Cases evaluated" / "Passed" column: 17 in build_golden_dataset.py, 16 in
 * generate_eval_dataset.py.
 */
export function printSummary(results: EvalResult[], label: string, labelWidth = 17): void {
  if (results.length === 0) {
    console.log(`\n${label}: no results.`);
    return;
  }
  const passed = results.filter((r) => r.overall_passed).length;
  console.log(`\n${label} Summary:`);
  console.log(`  ${ljust("Cases evaluated", labelWidth)}: ${results.length}`);
  console.log(`  ${ljust("Passed", labelWidth)}: ${passed}/${results.length}`);
  console.log(`  Avg overall score: ${avg(results.map((r) => r.overall_score ?? 0))}`);

  const sourceScores = new Map<string, number[]>();
  for (const r of results) {
    const st = pyStr(Object.hasOwn(r.metadata, "source_type") ? r.metadata.source_type : "unknown");
    sourceScores.set(st, [...(sourceScores.get(st) ?? []), r.overall_score ?? 0]);
  }
  console.log("\n  Per-source breakdown:");
  for (const [st, scores] of [...sourceScores].sort(([a], [b]) => compareCodePoints(a, b))) {
    console.log(`    ${ljust(st, 20)} avg=${avg(scores)}  n=${scores.length}`);
  }

  const criterionScores = new Map<string, number[]>();
  for (const r of results) {
    for (const s of r.scores) {
      criterionScores.set(s.criterion, [...(criterionScores.get(s.criterion) ?? []), s.score]);
    }
  }
  console.log("\n  Per-criterion breakdown:");
  for (const [criterion, scores] of criterionScores) {
    console.log(`    ${ljust(criterion, 30)} avg=${avg(scores)}`);
  }
}
