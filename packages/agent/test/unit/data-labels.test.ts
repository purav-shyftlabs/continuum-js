// Ported from tests/unit/agent/test_data_labels.py @ continuum 2.1.0 (fa2f7de)
//
// RunContext.dataLabels propagation through handoffs. Labels are generated.
import { compareCodePoints } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RunContext } from "../../src/index.js";

const labels = fc.uniqueArray(fc.string({ unit: "grapheme", maxLength: 8 }), { maxLength: 6 });
const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 50 });
};

describe("TestRunContextDataLabels", () => {
  it("test_default_is_empty_set", () => {
    const ctx = new RunContext({ runId: "r1" });
    expect(ctx.dataLabels).toBeInstanceOf(Set);
    expect(ctx.dataLabels.size).toBe(0);
  });

  it("test_set_on_construction", () => {
    run(
      fc.property(labels, (ls) => {
        const ctx = new RunContext({ runId: "r1", dataLabels: new Set(ls) });
        for (const l of ls) expect(ctx.dataLabels.has(l)).toBe(true);
      }),
    );
  });

  it("test_labels_in_to_dict", () => {
    run(
      fc.property(labels, (ls) => {
        const d = new RunContext({ runId: "r1", dataLabels: new Set(ls) }).toDict();
        expect(d).toHaveProperty("data_labels");
        for (const l of ls) expect(d.data_labels).toContain(l);
      }),
    );
  });

  it("test_to_dict_labels_are_sorted", () => {
    run(
      fc.property(labels, (ls) => {
        const d = new RunContext({ runId: "r1", dataLabels: new Set(ls) }).toDict();
        // Python sorted(): code-point order, not UTF-16 order.
        expect(d.data_labels).toEqual([...ls].sort(compareCodePoints));
      }),
    );
  });

  it("test_copy_preserves_labels", () => {
    run(
      fc.property(labels, fc.string(), (ls, extra) => {
        fc.pre(!ls.includes(extra));
        const ctx = new RunContext({ runId: "r1", dataLabels: new Set(ls) });
        const copied = new Set(ctx.dataLabels);
        expect(copied).toEqual(new Set(ls));
        copied.add(extra);
        expect(ctx.dataLabels.has(extra)).toBe(false);
      }),
    );
  });

  it("test_handoff_propagates_labels", () => {
    run(
      fc.property(labels, (ls) => {
        const source = new RunContext({ runId: "r1", dataLabels: new Set(ls) });
        const target = new RunContext({ runId: "r2", dataLabels: new Set(source.dataLabels) });
        expect(target.dataLabels).toEqual(new Set(ls));
      }),
    );
  });

  it("test_handoff_copy_is_independent", () => {
    run(
      fc.property(labels, fc.string(), (ls, extra) => {
        fc.pre(!ls.includes(extra));
        const source = new RunContext({ runId: "r1", dataLabels: new Set(ls) });
        const target = new RunContext({ runId: "r2", dataLabels: new Set(source.dataLabels) });
        target.dataLabels.add(extra);
        expect(source.dataLabels.has(extra)).toBe(false);
      }),
    );
  });

  it("test_empty_labels_propagate_correctly", () => {
    const source = new RunContext({ runId: "r1", dataLabels: new Set() });
    const target = new RunContext({ runId: "r2", dataLabels: new Set(source.dataLabels) });
    expect(target.dataLabels.size).toBe(0);
  });

  it("test_labels_mutable_after_creation", () => {
    run(
      fc.property(fc.string(), (label) => {
        const ctx = new RunContext({ runId: "r1" });
        ctx.dataLabels.add(label);
        expect(ctx.dataLabels.has(label)).toBe(true);
      }),
    );
  });
});
