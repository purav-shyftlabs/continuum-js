// TS-only: scripts/timing-report.live.ts against the real Python timing_report.py.
// fixtures/timing-report.json holds 60 generated probe logs (seeded, in gen_fixtures.py) and the
// Python report's exact output for each; the TS report must print the same bytes.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { report } from "../scripts/timing-report.live.ts";

const cases = JSON.parse(
  readFileSync(new URL("./fixtures/timing-report.json", import.meta.url), "utf8"),
) as { lines: string[]; exit: number; output: string }[];

const dir = mkdtempSync(join(tmpdir(), "timing-report-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("timing report matches Python timing_report.py", () => {
  it.each(cases.map((c, i) => [i, c] as const))("log %i", (i, c) => {
    const path = join(dir, `log-${i}.jsonl`);
    writeFileSync(path, `${c.lines.join("\n")}\n`);
    const expected = c.output.replaceAll("{path}", path);
    if (c.exit) expect(() => report(path)).toThrow(expected);
    else expect(report(path)).toBe(expected);
  });
});
