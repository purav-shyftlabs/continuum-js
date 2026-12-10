// Loads conformance/fixtures/pycompat/<name>.json (spec 08 section 4.2 case files).
import { readFileSync } from "node:fs";

export interface Case<I = Record<string, unknown>, E = unknown> {
  id: string;
  input: I;
  expected: E;
  notes?: string;
}

export function loadCases<I = Record<string, unknown>, E = unknown>(name: string): Case<I, E>[] {
  const url = new URL(`../../../../../conformance/fixtures/pycompat/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Case<I, E>[];
}

/** Float inputs that JSON cannot carry are written as Python's repr. */
export const toFloat = (v: number | string): number =>
  typeof v === "number" ? v : v === "nan" ? Number.NaN : v === "inf" ? Infinity : -Infinity;
