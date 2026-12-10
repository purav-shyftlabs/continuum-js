// Loads, validates and compares conformance cases (spec 08 section 4.2).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";

export type Compare = "bytes" | "json-ordered" | "json" | "semantic" | "regex";

export interface Case {
  id: string;
  area: string;
  kind: string;
  compare: Compare;
  // biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON, typed per adapter
  input: any;
  expected: unknown;
  generated_by: { sdk: string; version: string; sha: string };
  notes?: string;
}

/** An adapter maps a case input to the value compared against `expected`; throwing means "raises". */
export type Adapter = (input: Case["input"], c: Case) => unknown;

export const CONFORMANCE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const FIXTURES = join(CONFORMANCE_DIR, "fixtures");
const schema = JSON.parse(readFileSync(join(CONFORMANCE_DIR, "schema/case.schema.json"), "utf8"));
const validate = new Ajv({ allErrors: true }).compile(schema);

function jsonFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return jsonFiles(p);
    return e.name.endsWith(".json") ? [p] : [];
  });
}

/** Every case file of an area (parsed JSON), keyed by its path in the area dir without ".json". */
export function loadArea(area: string): Map<string, unknown> {
  const dir = join(FIXTURES, area);
  const files = new Map<string, unknown>();
  for (const path of jsonFiles(dir).sort()) {
    files.set(
      relative(dir, path).slice(0, -".json".length),
      JSON.parse(readFileSync(path, "utf8")),
    );
  }
  return files;
}

const asCases = (data: unknown): Case[] => (Array.isArray(data) ? data : [data]) as Case[];

/** Schema errors plus the checks JSON Schema cannot express: area matches its folder, ids unique. */
export function checkFile(area: string, file: string, data: unknown, seen: Set<string>): string[] {
  if (!validate(data)) {
    return (validate.errors ?? []).map((e) => `${file}${e.instancePath}: ${e.message}`);
  }
  const errors: string[] = [];
  for (const c of asCases(data)) {
    if (c.area !== area) errors.push(`${c.id}: area "${c.area}" is not the folder "${area}"`);
    if (!c.id.startsWith(`${area}.`)) errors.push(`${c.id}: id must start with "${area}."`);
    if (seen.has(c.id)) errors.push(`${c.id}: duplicate id`);
    seen.add(c.id);
  }
  return errors;
}

export function areas(): string[] {
  return readdirSync(FIXTURES, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/**
 * Keys in insertion order, recursively, so json-ordered can tell key order apart. Objects stay
 * objects ({ entries }) so `{a: 1}` never equals the array `[["a", 1]]`.
 */
const ordered = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(ordered)
    : v !== null && typeof v === "object"
      ? { entries: Object.entries(v).map(([k, x]) => [k, ordered(x)]) }
      : v;

function isError(v: unknown): v is { error: string; message?: string } {
  return v !== null && typeof v === "object" && !Array.isArray(v) && "error" in v;
}

/** Runs the adapter and asserts the result against the case by its compare mode. */
export function check(c: Case, adapter: Adapter): void {
  if (
    isError(c.expected) &&
    Object.keys(c.expected).every((k) => k === "error" || k === "message")
  ) {
    let thrown: unknown;
    try {
      adapter(c.input, c);
    } catch (e) {
      thrown = e;
    }
    expect(thrown, `${c.id} should raise ${c.expected.error}`).toBeInstanceOf(Error);
    // TS errors carry the Python class name as `pyName` where the port keeps it.
    const pyName = (thrown as { pyName?: string }).pyName;
    if (pyName !== undefined) expect(pyName).toBe(c.expected.error);
    if (pyName !== undefined && c.expected.message !== undefined) {
      expect((thrown as Error).message).toBe(c.expected.message);
    }
    return;
  }
  const actual = adapter(c.input, c);
  switch (c.compare) {
    case "bytes":
      expect(actual).toBe(c.expected);
      break;
    case "json":
      expect(actual).toEqual(c.expected);
      break;
    case "json-ordered":
      expect(ordered(actual)).toEqual(ordered(c.expected));
      break;
    case "regex":
      expect(actual).toMatch(new RegExp(c.expected as string));
      break;
    case "semantic":
      throw new Error(`${c.id}: semantic comparison needs an area comparator`);
  }
}

/** {@link check} for adapters that may return a promise: the settled value (or rejection) is checked. */
export async function checkAsync(c: Case, adapter: Adapter): Promise<void> {
  let settled: { value: unknown } | { error: unknown };
  try {
    settled = { value: await adapter(c.input, c) };
  } catch (e) {
    settled = { error: e };
  }
  check(c, () => {
    if ("error" in settled) throw settled.error;
    return settled.value;
  });
}

/**
 * Registers the suites of one area: every case file is schema-checked, then each case runs through
 * the adapter named after its file. `pending` names the work package that lands the TS side; until
 * then the adapter suite is skipped (never faked).
 */
export function defineArea(
  area: string,
  adapters: Record<string, Adapter>,
  pending?: string,
): void {
  const files = loadArea(area);
  describe(`${area} case files`, () => {
    const seen = new Set<string>();
    it.each([...files.keys()])("%s matches case.schema.json", (file) => {
      expect(checkFile(area, file, files.get(file), seen)).toEqual([]);
    });
    it.skipIf(pending !== undefined)("every case file has an adapter", () => {
      expect([...files.keys()].filter((f) => !adapters[f])).toEqual([]);
    });
  });
  const suite = pending === undefined ? describe : describe.skip;
  suite(pending === undefined ? `${area} adapters` : `${area} adapters: pending ${pending}`, () => {
    for (const [file, data] of files) {
      const adapter = adapters[file];
      // Pending areas still list their cases, as skipped tests.
      if (adapter || pending) {
        describe(file, () =>
          it.each(asCases(data))("$id", (c) => checkAsync(c, adapter ?? (() => {}))),
        );
      }
    }
  });
}
