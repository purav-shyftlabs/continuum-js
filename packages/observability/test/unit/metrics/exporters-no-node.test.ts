// TS-only: edge guard (spec 06 WP6). On a runtime without node: modules the StatsD and JSON file
// exporters log the import failure and return false instead of throwing; the composite still
// reports the exporters that worked.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  CompositeExporter,
  JSONFileExporter,
  MetricsExporter,
  StatsD_Exporter,
} from "../../../src/metrics/index.js";

vi.mock("node:dgram", () => {
  throw new Error("node:dgram is not available on this runtime");
});
vi.mock("node:fs/promises", () => {
  throw new Error("node:fs/promises is not available on this runtime");
});

class Ok extends MetricsExporter {
  override async export(): Promise<boolean> {
    return true;
  }
}

describe("exporters without node: modules", () => {
  it("StatsD and JSON file exporters return false for any metrics", async () => {
    await fc.assert(
      fc.asyncProperty(fc.record({ total_errors: fc.nat() }), fc.string(), async (errors, path) => {
        expect(await new StatsD_Exporter().export({ errors })).toBe(false);
        expect(await new JSONFileExporter(path || "m.json").export({ errors })).toBe(false);
      }),
      { numRuns: 20 },
    );
  });

  it("a composite succeeds when another exporter does", async () => {
    const node = [new StatsD_Exporter(), new JSONFileExporter("m.json")];
    expect(await new CompositeExporter(node).export({})).toBe(false);
    expect(await new CompositeExporter([...node, new Ok()]).export({})).toBe(true);
  });
});
