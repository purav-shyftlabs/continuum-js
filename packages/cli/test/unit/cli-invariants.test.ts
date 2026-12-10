// TS-only: generated-data invariants of the managed `.env` writer, exit-code mapping of the
// commander parser (spec 08 section 8.2 item 4); the packed asset is
// checked in test/integration/cli-pack.test.ts.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  _cmdDown,
  _cmdUp,
  applyManagedEnv,
  MANAGED_BEGIN,
  main,
  PROFILES,
  parseArgs,
  renderManagedBlock,
} from "../../src/index.js";

const line = fc.oneof(
  fc.constantFrom("", "# comment", MANAGED_BEGIN, "LANGFUSE_ENABLED=true", " TEMPORAL_ENABLED=x"),
  fc.string({ maxLength: 12 }),
);
const envText = fc.array(line, { maxLength: 8 }).map((l) => l.join("\n"));
const profile = fc.constantFrom(...Object.keys(PROFILES));

describe("managed env invariants", () => {
  it("applying a profile twice equals applying it once, and ends with exactly its block", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-prop-"));
    fc.assert(
      fc.property(envText, profile, profile, (text, first, second) => {
        const path = join(dir, ".env");
        writeFileSync(path, text);
        applyManagedEnv(path, first);
        applyManagedEnv(path, second);
        const once = readFileSync(path, "utf8");
        applyManagedEnv(path, second);
        expect(readFileSync(path, "utf8")).toBe(once);
        expect(once.endsWith(`${renderManagedBlock(second)}\n`)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });
});

describe("parser", () => {
  const quiet = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  it("rejects stray positionals and unknown flags like argparse", () => {
    quiet();
    expect(() => parseArgs(["mcp", "diff", "a", "b"])).toThrow();
    expect(() => parseArgs(["mcp", "approve", "a", "--approve"])).toThrow();
    expect(() => parseArgs(["up", "huge"])).toThrow();
  });

  it("maps usage errors and a missing subcommand to 2, help to 0", async () => {
    quiet();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(await main([])).toBe(2);
    expect(await main(["mcp"])).toBe(2);
    expect(await main(["bogus"])).toBe(2);
    expect(await main(["--help"])).toBe(0);
    expect(await main(["mcp", "diff", "--help"])).toBe(0);
  });

  it("defaults: up minimal, pins tool-pins.json, no tools", () => {
    expect(parseArgs(["up"]).profile).toBe("minimal");
    expect(parseArgs(["mcp", "approve", "s"])).toMatchObject({ pins: "tool-pins.json", tool: [] });
    expect(parseArgs(["down", "-v"]).volumes).toBe(true);
    expect(parseArgs(["logs", "svc", "-f"])).toMatchObject({ service: "svc", follow: true });
  });

  it("up refuses with Python's message and exit 1 when docker is not on PATH", () => {
    // An empty directory, not "": Bun's spawn falls back to a default PATH when PATH is empty.
    vi.stubEnv("PATH", mkdtempSync(join(tmpdir(), "no-docker-")));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(_cmdUp(parseArgs(["up"]))).toBe(1);
    expect(err).toHaveBeenCalledWith(
      "error: Docker is not installed or not on PATH. See https://docs.docker.com/get-docker/",
    );
    // down runs compose directly (as Python does): a missing docker is a non-zero exit, not a throw.
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(_cmdDown(parseArgs(["down"]))).not.toBe(0);
  });
});
