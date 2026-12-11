// TS-only: the role-effect INFO log of compressor.py (`_log_role_effect`), which no Python test covers.
import { pyLen, pyStr } from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { _logRoleEffect, type HeadroomMessage } from "../../src/index.js";

const ROLES = ["system", "user", "assistant", "tool", "a_longer_role"];
const msgs = fc.array(
  fc.record({ role: fc.constantFrom(...ROLES), content: fc.oneof(fc.string(), fc.constant(null)) }),
  { minLength: 1, maxLength: 6 },
);
const chars = (m: HeadroomMessage[]): number =>
  m.reduce((n, x) => n + (x.content == null ? 0 : pyLen(pyStr(x.content))), 0);
const num = (s: string): number => Number(s.replaceAll(",", ""));
const ROW =
  /^ {2}(\S+ *): ([ \d,]{9}) → ([ \d,]{9}) {2}\(([ +\-\d.%—]{7,})\)(?: {2}\[(\d+) msg\])?$/;

describe("role effect log", () => {
  it("logs no change when the content length is the same", async () => {
    await fc.assert(
      fc.asyncProperty(msgs, async (before) => {
        const logged = captureLogs({ logger: "continuum.llm.headroom.compressor" });
        await _logRoleEffect(before, structuredClone(before), "gpt-4");
        expect(logged.text()).toEqual([
          `headroom: no content change (${before.length} msgs, ${chars(before)} chars unchanged)`,
        ]);
      }),
      { numRuns: 20 },
    );
  });

  it("tables tokens by role, sorted, with a consistent total", async () => {
    await fc.assert(
      fc.asyncProperty(msgs, msgs, async (before, after) => {
        fc.pre(chars(before) !== chars(after));
        const logged = captureLogs({ logger: "continuum.llm.headroom.compressor" });
        await _logRoleEffect(before, after, "gpt-4");
        const [text] = logged.text();
        const [head, ...rows] = (text as string).split("\n");
        expect(head).toBe("headroom effect (tokens, tiktoken est. by role):");
        const parsed = rows.map((r) => ROW.exec(r));
        expect(parsed.every(Boolean)).toBe(true);
        // [label, before, after, pct, msgs] per row; the last row is the total
        const cells = (parsed as RegExpExecArray[]).map((m) => m.slice(1) as string[]);
        const total = cells.pop() as string[];
        const roles = cells.map((c) => (c[0] as string).trimEnd());
        expect(roles).toEqual([...new Set([...before, ...after].map((m) => m.role))].sort());
        expect(total[0]).toBe("TOTAL     ");
        // roles pad to 10 columns, as Python's {role:<10}
        for (const [label] of cells) {
          expect(label?.length).toBe(Math.max(10, (label as string).trimEnd().length));
        }
        for (const col of [1, 2]) {
          const sum = cells.reduce((n, c) => n + num(c[col] as string), 0);
          expect(num(total[col] as string)).toBe(sum);
        }
        for (const [label, b, , pct, count] of cells) {
          const role = (label as string).trimEnd();
          expect(Number(count)).toBe(after.filter((x) => x.role === role).length);
          // no tokens before means no percentage
          if (num(b as string) === 0) expect(pct?.trim()).toBe("—");
        }
      }),
      { numRuns: 20 },
    );
  });

  it("stays silent below INFO", async () => {
    const logged = captureLogs({ logger: "continuum.llm.headroom.compressor", level: "WARNING" });
    await _logRoleEffect([{ role: "user", content: "a" }], [{ role: "user", content: "ab" }], null);
    expect(logged.text()).toEqual([]);
  });
});
