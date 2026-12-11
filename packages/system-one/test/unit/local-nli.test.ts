// Ported from tests/unit/system_one/test_local_nli_backend.py @ continuum 2.1.0 (fa2f7de)
// The FakeCrossEncoder is injected through `crossEncoder`; each Python example becomes a property
// over generated states, hypotheses, scores and label orders. No model is downloaded here.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  type CrossEncoderLike,
  LocalNLIClassifier,
  type LocalNLIClassifierOptions,
} from "../../src/backends/local-nli.js";
import {
  BinaryQuestion,
  ChoiceQuestion,
  createClassifier,
  type Question,
  SystemOneBackendError,
  SystemOneNotConfiguredError,
} from "../../src/index.js";
import { defineSystemOneContract } from "../../src/testing.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import { qid, text } from "../helpers/jev-recorder.js";

useCleanSystemOneState();

const RUNS = { numRuns: 25 };
type Triple = [number, number, number];
const NAMES = ["contradiction", "entailment", "neutral"] as const;

/** Scores pairs from a script: hypothesis text -> (contradiction, entailment, neutral). */
class FakeCrossEncoder implements CrossEncoderLike {
  readonly config: { id2label: Record<number, string> };
  readonly calls: [string, string][][] = [];
  constructor(
    private readonly scores: Record<string, Triple> = {},
    options: { id2label?: Record<number, string>; fail?: Error } = {},
  ) {
    this.config = {
      id2label: options.id2label ?? { 0: "contradiction", 1: "entailment", 2: "neutral" },
    };
    this.fail = options.fail ?? null;
  }
  private readonly fail: Error | null;

  predict(pairs: [string, string][]): number[][] {
    if (this.fail) throw this.fail;
    this.calls.push([...pairs]);
    const order = [0, 1, 2].map((i) => String(this.config.id2label[i]).toLowerCase());
    return pairs.map(([, h]) => {
      const [c, e, n] = this.scores[h] ?? [0.2, 0.5, 0.3];
      const byName: Record<string, number> = { contradiction: c, entailment: e, neutral: n };
      return order.map((name) => byName[name] as number);
    });
  }
}

const local = (
  ce: CrossEncoderLike = new FakeCrossEncoder(),
  options: LocalNLIClassifierOptions = {},
) => new LocalNLIClassifier({ crossEncoder: ce, ...options });

const triple: fc.Arbitrary<Triple> = fc
  .tuple(
    fc.double({ min: 0.01, max: 1, noNaN: true }),
    fc.double({ min: 0.01, max: 1, noNaN: true }),
    fc.double({ min: 0, max: 1, noNaN: true }),
  )
  .map(([c, e, n]) => {
    const s = c + e + n;
    return [c / s, e / s, n / s];
  });
const blank = fc.constantFrom(null, "", "   ", "\n\t");
const labelsArb = fc.uniqueArray(qid, { minLength: 2, maxLength: 5 });
const modelId = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}\/[a-z][a-z0-9.-]{0,15}$/);

describe("TestHypotheses", () => {
  it("test_a_binary_question_uses_its_true_criterion_as_the_hypothesis", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, text, async (state, instructions, criterion) => {
        const ce = new FakeCrossEncoder();
        await local(ce).classify(state, {
          done: new BinaryQuestion({ instructions, true_criteria: criterion }),
        });
        expect(ce.calls[0]).toEqual([[state, criterion]]);
      }),
      RUNS,
    );
  });

  it("test_without_a_true_criterion_the_instructions_are_used", async () => {
    const instructions = fc.oneof(text, fc.dictionary(qid, text, { minKeys: 1, maxKeys: 3 }));
    await fc.assert(
      fc.asyncProperty(text, instructions, blank, async (state, ins, criterion) => {
        const ce = new FakeCrossEncoder();
        await local(ce).classify(state, {
          q: new BinaryQuestion({ instructions: ins, true_criteria: criterion }),
        });
        // json.dumps(ensure_ascii=False) for structured instructions (core's golden-tested port).
        const expected = typeof ins === "string" ? ins : pyJsonDumps(ins, { ensureAscii: false });
        expect(ce.calls[0]).toEqual([[state, expected]]);
      }),
      RUNS,
    );
  });

  it("test_a_choice_asks_one_hypothesis_per_label_description", async () => {
    const labelled = labelsArb.chain((labels) =>
      fc.tuple(
        fc.constant(labels),
        fc.array(fc.oneof(text, blank), { minLength: labels.length, maxLength: labels.length }),
      ),
    );
    await fc.assert(
      fc.asyncProperty(text, labelled, async (state, [labels, descriptions]) => {
        const ce = new FakeCrossEncoder();
        await local(ce).classify(state, {
          team: new ChoiceQuestion({
            instructions: "Which team?",
            labels: new Map(labels.map((l, i) => [l, descriptions[i]])),
          }),
        });
        const hypotheses = ce.calls[0]?.map(([, h]) => h);
        expect(hypotheses).toEqual(
          labels.map((l, i) =>
            typeof descriptions[i] === "string" && descriptions[i].trim() ? descriptions[i] : l,
          ),
        );
      }),
      RUNS,
    );
  });

  it("test_all_pairs_go_in_one_batch", async () => {
    const questions = fc.dictionary(
      qid,
      fc.oneof(
        text.map((t) => new BinaryQuestion({ instructions: t }) as Question),
        labelsArb.map(
          (ls) =>
            new ChoiceQuestion({
              instructions: "Pick",
              labels: new Map(ls.map((l) => [l, `${l} holds.`])),
            }) as Question,
        ),
      ),
      { minKeys: 1, maxKeys: 5 },
    );
    await fc.assert(
      fc.asyncProperty(text, questions, async (state, qs) => {
        const ce = new FakeCrossEncoder();
        await local(ce).classify(state, qs);
        const expected = Object.values(qs).reduce(
          (n, q) => n + (q instanceof ChoiceQuestion ? q.labels.size : 1),
          0,
        );
        expect(ce.calls.length).toBe(1);
        expect(ce.calls[0]?.length).toBe(expected);
      }),
      RUNS,
    );
  });
});

describe("TestProbabilities", () => {
  it("test_binary_is_entailment_against_contradiction", async () => {
    await fc.assert(
      fc.asyncProperty(text, triple, async (h, [c, e, n]) => {
        const ce = new FakeCrossEncoder({ [h]: [c, e, n] });
        const raw = await local(ce).classify("s", { q: new BinaryQuestion({ instructions: h }) });
        const d = raw.distributions.q as Record<string, number>;
        expect(d.true).toBeCloseTo(e / (e + c), 9);
        expect(d.false).toBeCloseTo(c / (e + c), 9);
      }),
      RUNS,
    );
  });

  it("test_choice_normalises_entailment_across_labels", async () => {
    const scripted = labelsArb.chain((labels) =>
      fc.tuple(
        fc.constant(labels),
        fc.array(triple, { minLength: labels.length, maxLength: labels.length }),
      ),
    );
    await fc.assert(
      fc.asyncProperty(scripted, async ([labels, triples]) => {
        const scores = Object.fromEntries(
          labels.map((l, i) => [`${l} holds.`, triples[i] as Triple]),
        );
        const raw = await local(new FakeCrossEncoder(scores)).classify("s", {
          q: new ChoiceQuestion({
            instructions: "Pick",
            labels: new Map(labels.map((l) => [l, `${l} holds.`])),
          }),
        });
        const total = triples.reduce((sum, t) => sum + t[1], 0);
        const d = raw.distributions.q as Map<string, number>;
        expect([...d.keys()]).toEqual(labels);
        labels.forEach((l, i) => {
          expect(d.get(l)).toBeCloseTo((triples[i] as Triple)[1] / total, 9);
        });
      }),
      RUNS,
    );
  });

  it("test_the_models_own_label_order_is_respected", async () => {
    const order = fc.shuffledSubarray([...NAMES], { minLength: 3, maxLength: 3 });
    const cased = fc.constantFrom(
      (s: string) => s,
      (s: string) => s.toUpperCase(),
      (s: string) => s[0]?.toUpperCase() + s.slice(1),
    );
    await fc.assert(
      fc.asyncProperty(order, cased, triple, async (names, caseFn, [c, e, n]) => {
        const id2label = Object.fromEntries(names.map((name, i) => [i, caseFn(name)]));
        const ce = new FakeCrossEncoder({ "It is done.": [c, e, n] }, { id2label });
        const raw = await local(ce).classify("s", {
          q: new BinaryQuestion({ instructions: "It is done." }),
        });
        expect((raw.distributions.q as Record<string, number>).true).toBeCloseTo(e / (e + c), 9);
      }),
      RUNS,
    );
  });
});

describe("TestFailuresAndLoading", () => {
  it("test_a_model_error_is_a_backend_error", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (message) => {
        const ce = new FakeCrossEncoder({}, { fail: new RangeError(message) });
        const err = await local(ce)
          .classify("s", { q: new BinaryQuestion({ instructions: "x." }) })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect((err as Error).message).toBe("The local NLI model failed (RangeError).");
      }),
      RUNS,
    );
  });

  it("test_a_model_without_entailment_labels_is_refused", async () => {
    const names = fc.uniqueArray(fc.stringMatching(/^[A-Z_]{1,10}[0-9]?$/), {
      minLength: 3,
      maxLength: 3,
    });
    await fc.assert(
      fc.asyncProperty(names, modelId, async (labels, model) => {
        fc.pre(!labels.some((l) => ["ENTAILMENT", "CONTRADICTION"].includes(l)));
        const ce = new FakeCrossEncoder(
          {},
          { id2label: Object.fromEntries(labels.map((l, i) => [i, l])) },
        );
        const err = await local(ce, { model })
          .classify("s", { q: new BinaryQuestion({ instructions: "x." }) })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(SystemOneNotConfiguredError);
        expect((err as Error).message).toBe(
          `Model '${model}' does not label its outputs 'entailment'/'contradiction'; ` +
            "the local System One backend needs an NLI cross-encoder.",
        );
      }),
      RUNS,
    );
  });

  it("test_missing_sentence_transformers_names_the_extra", async () => {
    vi.resetModules();
    vi.doMock("@huggingface/transformers", () => {
      throw new Error("Cannot find module '@huggingface/transformers'");
    });
    try {
      const mod = await import("../../src/backends/local-nli.js");
      const { BinaryQuestion } = await import("../../src/types.js");
      const backend = new mod.LocalNLIClassifier({ model: "cross-encoder/nli-deberta-v3-small" });
      const err = await backend
        .classify("s", { q: new BinaryQuestion({ instructions: "x." }) })
        .catch((e: unknown) => e);
      // A fresh module graph: check the brand by name rather than by class identity.
      expect((err as Error).name).toBe("SystemOneNotConfiguredError");
      expect((err as Error).message).toContain("@huggingface/transformers");
    } finally {
      vi.doUnmock("@huggingface/transformers");
    }
  });

  it("test_the_model_is_loaded_once", async () => {
    await fc.assert(
      fc.asyncProperty(
        modelId,
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        async (model, n, parallel) => {
          const loads: string[] = [];
          const spy = vi
            .spyOn(LocalNLIClassifier.prototype, "_load")
            .mockImplementation(async function (this: LocalNLIClassifier) {
              loads.push(this.model);
              return new FakeCrossEncoder();
            });
          const backend = new LocalNLIClassifier({ model });
          const ask = () =>
            backend.classify("s", { q: new BinaryQuestion({ instructions: "x." }) });
          if (parallel) await Promise.all(Array.from({ length: n }, ask));
          else for (let i = 0; i < n; i++) await ask();
          expect(loads).toEqual([model]);
          spy.mockRestore();
        },
      ),
      RUNS,
    );
  });

  it("test_constructing_it_loads_nothing", () => {
    const spy = vi.spyOn(LocalNLIClassifier.prototype, "_load").mockImplementation(() => {
      throw new Error("model loaded at construction");
    });
    fc.assert(
      fc.property(modelId, (model) => {
        new LocalNLIClassifier({ model });
      }),
      RUNS,
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it("test_it_declares_itself_local_and_text_only", () => {
    const caps = local().capabilities;
    expect(caps.egress).toBe("local");
    expect(caps.structured_state).toBe(false);
    expect(caps.question_types).toEqual(new Set(["binary", "choice"]));
  });

  it("test_the_registry_builds_it_from_a_spec", () => {
    fc.assert(
      fc.property(modelId, (model) => {
        const backend = createClassifier(`local:${model}`) as LocalNLIClassifier;
        expect([backend.name, backend.model]).toEqual(["local", model]);
        expect(backend).toBeInstanceOf(LocalNLIClassifier);
      }),
      RUNS,
    );
  });
});

describe("TestLocalNLIMeetsTheContract", () => {
  defineSystemOneContract({
    latencyBudgetMs: 200.0, // fake model: this checks the adapter's own overhead
    makeClassifier: () => local(),
    makeFailingClassifier: () =>
      local(new FakeCrossEncoder({}, { fail: new Error("CUDA out of memory") })),
  });
});
