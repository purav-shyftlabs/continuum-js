// TS-only: LangfuseDatasetClient against a fake observability wrapper (spec 07 §2, §3.7).
import { type IContainer, setContainerLocator } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CriterionScore,
  EvalCase,
  EvalResult,
  LangfuseDatasetClient,
  type LangfuseDatasetWrapper,
} from "../../src/index.js";

const key = fc.string().filter((k) => k !== "__proto__" && k !== "case_id");
const meta = fc.dictionary(key, fc.jsonValue());

function fakeWrapper(over: Partial<Record<string, unknown>> = {}) {
  return {
    getDataset: vi.fn(async () => null as unknown),
    createDataset: vi.fn(async () => ({ name: "ds" })),
    createDatasetItem: vi.fn(async () => ({ id: "item-1" }) as unknown),
    score: vi.fn(),
    ...over,
  } satisfies LangfuseDatasetWrapper;
}
afterEach(() => setContainerLocator(null));

describe("LangfuseDatasetClient", () => {
  it("every method is a safe no-op without a Langfuse client", async () => {
    setContainerLocator(() => ({ langfuseClient: null }) as unknown as IContainer);
    const ds = new LangfuseDatasetClient("ds");
    const c = new EvalCase({ input_text: "q" });
    expect(await ds.ensureDatasetExists()).toBeNull();
    expect(await ds.uploadCase(c)).toBeNull();
    expect(await ds.uploadBulkCases([c])).toEqual({});
    await ds.linkRun("i", { traceId: "t", runName: "r" });
    await ds.uploadScores(new EvalResult(), { traceId: "t" });
    expect(await ds.fetchCases()).toEqual([]);
    setContainerLocator(null); // no runtime registered: logged at debug, still null
    expect(await new LangfuseDatasetClient("ds").ensureDatasetExists()).toBeNull();
  });

  it("resolves the wrapper lazily from the container", async () => {
    const lf = fakeWrapper();
    setContainerLocator(() => ({ langfuseClient: lf }) as unknown as IContainer);
    await new LangfuseDatasetClient("ds").ensureDatasetExists();
    expect(lf.getDataset).toHaveBeenCalledWith("ds");
  });

  it("ensureDatasetExists returns an existing dataset or creates it", async () => {
    const existing = { name: "ds" };
    const lf1 = fakeWrapper({ getDataset: vi.fn(async () => existing) });
    expect(
      await new LangfuseDatasetClient("ds", { langfuseClient: lf1 }).ensureDatasetExists(),
    ).toBe(existing);
    expect(lf1.createDataset).not.toHaveBeenCalled();
    const lf2 = fakeWrapper();
    const ds = new LangfuseDatasetClient("ds", { langfuseClient: lf2 });
    await ds.ensureDatasetExists({ description: "d", metadata: { a: 1 } });
    expect(lf2.createDataset).toHaveBeenCalledWith("ds", { description: "d", metadata: { a: 1 } });
  });

  it("ensureDatasetExists does not swallow errors", async () => {
    const lf = fakeWrapper({ getDataset: vi.fn(async () => Promise.reject(new Error("down"))) });
    await expect(
      new LangfuseDatasetClient("ds", { langfuseClient: lf }).ensureDatasetExists(),
    ).rejects.toThrow("down");
  });

  it("uploadCase sends {input_text, context} and metadata with case_id last-wins", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.array(fc.string()), meta, meta, async (q, ctx, m, extra) => {
        const lf = fakeWrapper();
        const c = new EvalCase({ input_text: q, context: ctx, metadata: { ...m, case_id: "x" } });
        const id = await new LangfuseDatasetClient("ds", { langfuseClient: lf }).uploadCase(c, {
          extraMetadata: extra,
        });
        expect(id).toBe("item-1");
        expect(lf.createDatasetItem).toHaveBeenCalledWith("ds", {
          input: { input_text: q, context: ctx },
          expected_output: null,
          metadata: { ...m, ...extra, case_id: c.case_id },
        });
      }),
    );
  });

  it("uploadCase returns null for a missing item or an empty id", async () => {
    for (const item of [null, {}, { id: "" }]) {
      const lf = fakeWrapper({ createDatasetItem: vi.fn(async () => item) });
      const ds = new LangfuseDatasetClient("ds", { langfuseClient: lf });
      expect(await ds.uploadCase(new EvalCase({ input_text: "q" }))).toBeNull();
    }
  });

  it("uploadBulkCases maps case_id to item id for the uploaded cases only", async () => {
    let n = 0;
    const lf = fakeWrapper({
      createDatasetItem: vi.fn(async () => (n++ % 2 === 0 ? { id: `i${n}` } : null)),
    });
    const cases = [0, 1, 2].map((i) => new EvalCase({ input_text: `q${i}`, case_id: `c${i}` }));
    const mapping = await new LangfuseDatasetClient("ds", { langfuseClient: lf }).uploadBulkCases(
      cases,
    );
    expect(mapping).toEqual({ c0: "i1", c2: "i3" });
  });

  it("uploadScores names scores <evaluator>/<criterion> and <evaluator>/overall", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            c: fc.string(),
            s: fc.double({ min: 0, max: 1, noNaN: true }),
            r: fc.string(),
          }),
        ),
        fc.string(),
        async (rows, name) => {
          const lf = fakeWrapper();
          const result = new EvalResult({
            evaluator_name: name,
            scores: rows.map(
              (x) =>
                new CriterionScore({ criterion: x.c, score: x.s, passed: true, reasoning: x.r }),
            ),
          });
          result.computeOverall();
          await new LangfuseDatasetClient("ds", { langfuseClient: lf }).uploadScores(result, {
            traceId: "t1",
          });
          const expected = rows.map((x) => ({
            trace_id: "t1",
            observation_id: null,
            name: `${name}/${x.c}`,
            value: x.s,
            comment: x.r || null,
            data_type: "NUMERIC",
          }));
          if (rows.length > 0) {
            expected.push({
              trace_id: "t1",
              observation_id: null,
              name: `${name}/overall`,
              value: result.overall_score as number,
              comment: `passed=${result.overall_passed ? "True" : "False"}`,
              data_type: "NUMERIC",
            });
          }
          expect(lf.score.mock.calls.map(([o]) => o)).toEqual(expected);
        },
      ),
    );
  });

  it("uploadScores does not swallow errors", async () => {
    const lf = fakeWrapper({ score: vi.fn(() => Promise.reject(new Error("boom"))) });
    const r = new EvalResult({
      scores: [new CriterionScore({ criterion: "c", score: 1, passed: true })],
    });
    await expect(
      new LangfuseDatasetClient("ds", { langfuseClient: lf }).uploadScores(r, { traceId: "t" }),
    ).rejects.toThrow("boom");
  });

  it("fetchCases maps dict and non-dict inputs, expected output and item id", async () => {
    const items = [
      {
        id: "a",
        input: { input_text: "q", context: ["x"] },
        expectedOutput: 42,
        metadata: { k: 1 },
      },
      { id: 7, input: "plain", expected_output: null, metadata: null },
      { id: null, input: null },
    ];
    const lf = fakeWrapper({ getDataset: vi.fn(async () => ({ items })) });
    const ds = new LangfuseDatasetClient("ds", { langfuseClient: lf });
    const cases = await ds.fetchCases();
    expect(cases.map((c) => [c.input_text, c.context, c.expected_output, c.metadata])).toEqual([
      ["q", ["x"], "42", { k: 1, langfuse_item_id: "a" }],
      ["plain", [], null, { langfuse_item_id: "7" }],
      ["", [], null, { langfuse_item_id: "" }],
    ]);
    expect(await ds.fetchCases(1)).toHaveLength(1);
  });

  it("fetchCases returns [] when the dataset is missing or the call fails", async () => {
    const missing = fakeWrapper();
    expect(await new LangfuseDatasetClient("ds", { langfuseClient: missing }).fetchCases()).toEqual(
      [],
    );
    const failing = fakeWrapper({ getDataset: vi.fn(async () => Promise.reject(new Error("x"))) });
    expect(await new LangfuseDatasetClient("ds", { langfuseClient: failing }).fetchCases()).toEqual(
      [],
    );
  });

  it("linkRun links the item to the trace through the raw SDK and swallows errors", async () => {
    const link = vi.fn();
    const raw = {
      getDataset: vi.fn(async () => ({
        items: [
          { id: "other", link: vi.fn() },
          { id: "item-1", link },
        ],
      })),
      fetchTrace: vi.fn(async () => ({ data: {} })),
    };
    const ds = new LangfuseDatasetClient("ds", { langfuseClient: fakeWrapper({ client: raw }) });
    await ds.linkRun("item-1", { traceId: "t", runName: "v1", runDescription: "d" });
    expect(raw.fetchTrace).toHaveBeenCalledWith("t");
    expect(link).toHaveBeenCalledWith({ id: "t" }, "v1", { description: "d", metadata: {} });

    await ds.linkRun("missing", { traceId: "t", runName: "v1" }); // warns, no link
    expect(link).toHaveBeenCalledTimes(1);
    raw.fetchTrace.mockRejectedValueOnce(new Error("no trace"));
    await expect(ds.linkRun("item-1", { traceId: "t", runName: "v1" })).resolves.toBeUndefined();
    const viaPrivate = new LangfuseDatasetClient("ds", {
      langfuseClient: fakeWrapper({ _client: raw }),
    });
    await viaPrivate.linkRun("item-1", { traceId: "t2", runName: "v2" });
    expect(link).toHaveBeenLastCalledWith({ id: "t2" }, "v2", {
      description: undefined,
      metadata: {},
    });
    // No raw client: nothing to call.
    await new LangfuseDatasetClient("ds", { langfuseClient: fakeWrapper() }).linkRun("i", {
      traceId: "t",
      runName: "r",
    });
  });
});
