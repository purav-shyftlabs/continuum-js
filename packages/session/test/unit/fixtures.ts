// Loads conformance/fixtures/session/<name>.json (spec 08 section 4.2 case files).
import { readFileSync } from "node:fs";

export interface SessionCase<I> {
  id: string;
  input: I;
  expected: unknown;
}

export function loadCases<I>(name: string): SessionCase<I>[] {
  const url = new URL(`../../../../conformance/fixtures/session/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as SessionCase<I>[];
}

export const isError = (e: unknown): e is { error: string; message: string } =>
  typeof e === "object" && e !== null && "error" in e;
