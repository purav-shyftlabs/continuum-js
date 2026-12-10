// TS-only: the transformers.js loader of the local NLI backend (spec 07 section 4 item 11), against a
// mocked `@huggingface/transformers` module. No model is downloaded.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import { qid, text } from "../helpers/jev-recorder.js";

useCleanSystemOneState();

const RUNS = { numRuns: 15 };
const logit = fc.double({ min: -20, max: 20, noNaN: true });

interface Loaded {
  ids: string[];
  options: unknown[];
  tokenized: unknown[][];
}

async function fresh(logits: number[][], fail?: Error) {
  const loaded: Loaded = { ids: [], options: [], tokenized: [] };
  vi.resetModules();
  vi.doMock("@huggingface/transformers", () => ({
    AutoTokenizer: {
      from_pretrained: async (id: string) => {
        loaded.ids.push(id);
        return (...args: unknown[]) => {
          loaded.tokenized.push(args);
          return { input_ids: "ids" };
        };
      },
    },
    AutoModelForSequenceClassification: {
      from_pretrained: async (_id: string, options: unknown) => {
        if (fail) throw fail;
        loaded.options.push(options);
        return Object.assign(async () => ({ logits: { tolist: () => logits } }), {
          config: { id2label: { 0: "contradiction", 1: "entailment", 2: "neutral" } },
        });
      },
    },
  }));
  const mod = await import("../../src/backends/local-nli.js");
  const types = await import("../../src/types.js");
  return { mod, types, loaded };
}

afterEach(() => {
  vi.doUnmock("@huggingface/transformers");
});

describe("local NLI over transformers.js", () => {
  it("loads the ONNX mirror of the default model but reports the HF id", async () => {
    const { mod, types, loaded } = await fresh([[0, 1, 0]]);
    const backend = new mod.LocalNLIClassifier();
    const raw = await backend.classify("s", {
      q: new types.BinaryQuestion({ instructions: "x." }),
    });
    expect(loaded.ids).toEqual(["Xenova/nli-deberta-v3-small"]);
    expect(raw.model).toBe(mod.DEFAULT_MODEL);
  });

  it("passes other ids through, forwards the device, and tokenises premise/hypothesis pairs", async () => {
    await fc.assert(
      fc.asyncProperty(
        qid,
        fc.option(fc.constantFrom("cpu", "webgpu")),
        text,
        async (m, device, state) => {
          const { mod, types, loaded } = await fresh([[0, 0, 0]]);
          const model = `org/${m}`;
          await new mod.LocalNLIClassifier({ model, device }).classify(state, {
            q: new types.BinaryQuestion({ instructions: "x." }),
          });
          expect(loaded.ids).toEqual([model]);
          expect(loaded.options).toEqual([device ? { device } : {}]);
          expect(loaded.tokenized).toEqual([
            [[state], { text_pair: ["x."], padding: true, truncation: true }],
          ]);
        },
      ),
      RUNS,
    );
  });

  it("turns logits into softmax probabilities before the NLI maths", async () => {
    await fc.assert(
      fc.asyncProperty(fc.tuple(logit, logit, logit), async ([c, e, n]) => {
        const { mod, types } = await fresh([[c, e, n]]);
        const raw = await new mod.LocalNLIClassifier().classify("s", {
          q: new types.BinaryQuestion({ instructions: "x." }),
        });
        // softmax(c, e, n) then e/(e+c) equals the logistic of e - c.
        const p = (raw.distributions.q as Record<string, number>).true;
        expect(p).toBeCloseTo(1 / (1 + Math.exp(c - e)), 9);
      }),
      RUNS,
    );
  });

  it("a model without ONNX weights is a not-configured error naming ONNX", async () => {
    const { mod, types } = await fresh([], new Error("Could not locate file: onnx/model.onnx"));
    const err = await new mod.LocalNLIClassifier({ model: "cross-encoder/other" })
      .classify("s", { q: new types.BinaryQuestion({ instructions: "x." }) })
      .then(
        () => new Error("did not throw"),
        (e: unknown) => e as Error,
      );
    expect(err.name).toBe("SystemOneNotConfiguredError");
    expect(err.message).toContain("ONNX");
    expect(err.message).toContain("'cross-encoder/other'");
  });
});
