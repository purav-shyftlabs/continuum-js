// Ported from tests/unit/system_one/test_layer.py @ continuum 2.1.0 (fa2f7de)
// Each Python example becomes a property over generated questions, distributions and backends.
import {
  AccessPolicy,
  compareCodePoints,
  isPolicyDenied,
  PolicyDeniedError,
  PolicyStore,
  pyRepr,
  settings,
  useActivePolicy,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BinaryQuestion,
  ChoiceQuestion,
  classify,
  type Question,
  type QuestionKind,
  ScoreQuestion,
  SystemOneAccessDeniedError,
  SystemOneCapabilityError,
  SystemOneDisabledError,
  SystemOneError,
  SystemOneResponseError,
  systemOneDisabled,
} from "../../src/index.js";
import { ValueError } from "../../src/types.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import { type AnswerFn, FakeClassifier } from "../helpers/fake-classifier.js";

useCleanSystemOneState();

// ── generators ──────────────────────────────────────────────────────────────

const text = fc.stringMatching(/^[A-Za-z][A-Za-z ?]{0,24}$/);
const qid = fc.stringMatching(/^[a-z][a-z0-9_]{0,7}$/);
const qids = (min = 1, max = 6) => fc.uniqueArray(qid, { minLength: min, maxLength: max });
const labelsArb = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 2, maxLength: 6 });
const weight = fc.double({ min: 0.01, max: 1, noNaN: true });
// Hundredths: distinct weights stay ordered after normalising, so the first argmax is stable.
const coarse = fc.integer({ min: 1, max: 100 }).map((n) => n / 100);
const kindArb = fc.constantFrom<QuestionKind>("binary", "choice", "score");
const unit = fc.double({ min: 0, max: 1, noNaN: true });
const state = fc.oneof(text, fc.dictionary(qid, fc.oneof(fc.integer(), text)));

const _binary = (instructions = "Is it urgent?") => new BinaryQuestion({ instructions });
const _choice = (labels: readonly string[] = ["billing", "technical", "none"]) =>
  new ChoiceQuestion({
    instructions: "Which team?",
    labels: new Map(labels.map((l) => [l, null])),
  });
const _score = (levels: readonly string[] = ["calm", "concerned", "angry"]) =>
  new ScoreQuestion({ instructions: "How frustrated?", levels });
const makers = { _binary: () => _binary(), _choice: () => _choice(), _score: () => _score() };
const make = (kind: QuestionKind): Question =>
  kind === "binary" ? _binary() : kind === "choice" ? _choice() : _score();

const sum = (xs: Iterable<number>) => [...xs].reduce((a, b) => a + b, 0);
const firstArgmax = (xs: readonly number[]) => xs.indexOf(Math.max(...xs));
const binaryOf = (p: number) => ({ true: p, false: 1 - p });

/** An answer function that returns `dist` for every question. */
const always =
  (dist: Record<string, unknown>): AnswerFn =>
  () =>
    dist;

// ── Question types ──────────────────────────────────────────────────────────

describe("TestQuestionTypesRejectWhatCannotBeAnswered", () => {
  it("test_a_choice_needs_at_least_two_labels", () => {
    fc.assert(
      fc.property(fc.uniqueArray(qid, { maxLength: 4 }), text, (labels, instructions) => {
        const build = () =>
          new ChoiceQuestion({ instructions, labels: new Map(labels.map((l) => [l, null])) });
        if (labels.length < 2) {
          expect(build).toThrow(ValueError);
          expect(build).toThrow("A ChoiceQuestion needs at least two labels.");
        } else expect([...build().labels.keys()]).toEqual(labels);
      }),
    );
  });

  it("test_a_score_needs_at_least_two_levels", () => {
    fc.assert(
      fc.property(fc.array(text, { maxLength: 4 }), text, (levels, instructions) => {
        const build = () => new ScoreQuestion({ instructions, levels });
        if (levels.length < 2) {
          expect(build).toThrow(RangeError);
          expect(build).toThrow("A ScoreQuestion needs at least two levels.");
        } else expect(build().levels).toEqual(levels);
      }),
    );
  });

  it("test_instructions_must_not_be_empty", () => {
    const blank = fc.oneof(
      fc.stringMatching(/^[ \t\n\r\f\v]*$/),
      fc.constantFrom<unknown>(null, undefined, {}, [], 0, false),
    );
    fc.assert(
      fc.property(blank, (instructions) => {
        const i = instructions as string;
        const builds = [
          () => new BinaryQuestion({ instructions: i }),
          () => new ChoiceQuestion({ instructions: i, labels: { a: null, b: null } }),
          () => new ScoreQuestion({ instructions: i, levels: [0, 1] }),
        ];
        for (const build of builds) {
          expect(build).toThrow(ValueError);
          expect(build).toThrow("A System One question needs non-empty instructions.");
        }
      }),
    );
  });

  it("test_labels_are_copied_so_the_caller_cannot_edit_a_sent_question", () => {
    fc.assert(
      fc.property(labelsArb, qid, (names, extra) => {
        const labels: Record<string, unknown> = Object.fromEntries(names.map((l) => [l, null]));
        const q = new ChoiceQuestion({ instructions: "Pick", labels });
        labels[`${extra}_new`] = null;
        delete labels[names[0] as string];
        expect([...q.labels.keys()]).toEqual(names);
        expect(Object.isFrozen(q)).toBe(true);
      }),
    );
  });
});

// ── Answers ─────────────────────────────────────────────────────────────────

describe("TestAnswers", () => {
  it("test_a_binary_answer_carries_the_probability_of_true", async () => {
    await fc.assert(
      fc.asyncProperty(unit, state, async (p, s) => {
        const backend = new FakeClassifier({ answer: always(binaryOf(p)) });
        const resp = await classify(s, { urgent: _binary() }, { classifier: backend });
        const answer = resp.binary("urgent");
        expect(answer.kind).toBe("binary");
        expect(answer.probability).toBeCloseTo(p, 12);
        expect(answer.probabilities.true).toBeCloseTo(p, 12);
        expect(answer.probabilities.false).toBeCloseTo(1 - p, 12);
      }),
    );
  });

  it("test_a_choice_answer_selects_the_most_probable_label", async () => {
    await fc.assert(
      fc.asyncProperty(
        labelsArb,
        fc.array(coarse, { minLength: 6, maxLength: 6 }),
        async (labels, w) => {
          const weights = labels.map((_, i) => w[i] as number);
          const dist = Object.fromEntries(labels.map((l, i) => [l, weights[i]]));
          const backend = new FakeClassifier({ answer: always(dist) });
          const resp = await classify("state", { team: _choice(labels) }, { classifier: backend });
          const best = firstArgmax(weights);
          const answer = resp.choice("team");
          expect(answer.label).toBe(labels[best]);
          expect(answer.probabilities[labels[best] as string]).toBeCloseTo(
            (weights[best] as number) / sum(weights),
            12,
          );
        },
      ),
    );
  });

  it("test_a_score_answer_is_the_expected_level", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(weight, { minLength: 2, maxLength: 7 }), async (weights) => {
        const total = sum(weights);
        const backend = new FakeClassifier({
          answer: () => new Map(weights.map((w, i) => [i, w])),
        });
        const levels = weights.map((_, i) => `level ${i}`);
        const resp = await classify(
          "state",
          { frustration: _score(levels) },
          { classifier: backend },
        );
        const answer = resp.score("frustration");
        expect(answer.expected).toBeCloseTo(sum(weights.map((w, i) => (i * w) / total)), 9);
        expect(Object.keys(answer.probabilities)).toEqual(levels.map((_, i) => String(i)));
        weights.forEach((w, i) => {
          expect(answer.probabilities[i]).toBeCloseTo(w / total, 12);
        });
      }),
    );
  });

  it("test_a_distribution_that_does_not_sum_to_one_is_normalised", async () => {
    await fc.assert(
      fc.asyncProperty(
        // Three or more labels: with two outcomes a value above 1 is refused (Python parity).
        fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 3, maxLength: 6 }),
        fc.array(fc.double({ min: 0.01, max: 1e6, noNaN: true }), { minLength: 6, maxLength: 6 }),
        async (labels, w) => {
          const weights = labels.map((_, i) => w[i] as number);
          const backend = new FakeClassifier({
            answer: always(Object.fromEntries(labels.map((l, i) => [l, weights[i]]))),
          });
          const resp = await classify("state", { team: _choice(labels) }, { classifier: backend });
          const probs = resp.choice("team").probabilities;
          expect(sum(Object.values(probs))).toBeCloseTo(1, 9);
          labels.forEach((l, i) => {
            expect(probs[l]).toBeCloseTo((weights[i] as number) / sum(weights), 12);
          });
        },
      ),
    );
  });
});

describe("TestConfidenceIsTheBackendsOwn", () => {
  it.each(Object.keys(makers))("test_the_backends_confidence_is_passed_through[%s]", async (m) => {
    await fc.assert(
      fc.asyncProperty(unit, async (rc) => {
        const backend = new FakeClassifier({ rawConfidence: rc });
        const resp = await classify(
          "s",
          { q: makers[m as keyof typeof makers]() },
          { classifier: backend },
        );
        expect(resp.answers.q?.confidence).toBe(rc);
      }),
    );
  });

  it.each(Object.keys(makers))("test_without_one_it_is_none[%s]", async (m) => {
    await fc.assert(
      fc.asyncProperty(state, async (s) => {
        const resp = await classify(
          s,
          { q: makers[m as keyof typeof makers]() },
          {
            classifier: new FakeClassifier(),
          },
        );
        expect(resp.answers.q?.confidence).toBeNull();
      }),
    );
  });

  it("test_an_even_split_still_reports_the_backends_figure", async () => {
    await fc.assert(
      fc.asyncProperty(unit, async (rc) => {
        const backend = new FakeClassifier({ answer: always(binaryOf(0.5)), rawConfidence: rc });
        const resp = await classify("s", { q: _binary() }, { classifier: backend });
        expect(resp.binary("q").confidence).toBe(rc);
      }),
    );
  });

  it("test_an_answer_continuum_built_has_none", async () => {
    await fc.assert(
      fc.asyncProperty(unit, labelsArb, async (rc, labels) => {
        const backend = new FakeClassifier({ kinds: ["binary"], rawConfidence: rc });
        const resp = await classify("s", { q: _choice(labels) }, { classifier: backend });
        expect(resp.choice("q").filled_in).toBe(true);
        expect(resp.choice("q").confidence).toBeNull();
      }),
    );
  });

  it.each(Object.keys(makers))("test_there_is_no_second_confidence[%s]", async (m) => {
    await fc.assert(
      fc.asyncProperty(fc.option(unit, { nil: null }), async (rc) => {
        const resp = await classify(
          "s",
          { q: makers[m as keyof typeof makers]() },
          {
            classifier: new FakeClassifier({ rawConfidence: rc }),
          },
        );
        expect("raw_confidence" in (resp.answers.q as object)).toBe(false);
      }),
    );
  });
});

describe("TestABackendAnswerThatCannotBeTrustedIsRefused", () => {
  it("test_a_missing_answer_is_an_error", async () => {
    await fc.assert(
      fc.asyncProperty(qids(2), fc.nat(), async (ids, pick) => {
        const dropped = ids[pick % ids.length] as string;
        class Forgetful extends FakeClassifier {
          override async classify(s: unknown, questions: Record<string, Question>) {
            const raw = await super.classify(s, questions);
            delete raw.distributions[dropped];
            return raw;
          }
        }
        const questions = Object.fromEntries(ids.map((id) => [id, _binary()]));
        const p = classify("s", questions, { classifier: new Forgetful() });
        await expect(p).rejects.toThrow(SystemOneResponseError);
        await expect(p).rejects.toThrow(`The backend returned no answer for '${dropped}'.`);
      }),
    );
  });

  it("test_a_probability_outside_zero_to_one_is_an_error", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 1, max: 1e6, noNaN: true, minExcluded: true }),
        async (p) => {
          const backend = new FakeClassifier({ answer: always(binaryOf(p)) });
          const r = classify("s", { q: _binary() }, { classifier: backend });
          // "true" is checked first and is above 1; a negative "false" alone is invalid.
          await expect(r).rejects.toThrow("The answer for 'q' has a probability above 1.");
          const neg = new FakeClassifier({ answer: always({ true: 1 - p, false: 1 - p }) });
          await expect(classify("s", { q: _binary() }, { classifier: neg })).rejects.toThrow(
            "The answer for 'q' has an invalid probability.",
          );
        },
      ),
    );
  });

  it("test_a_nan_probability_is_an_error", async () => {
    const bad = fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "0.5",
      null,
    );
    await fc.assert(
      fc.asyncProperty(bad, unit, fc.boolean(), async (b, p, first) => {
        const dist = first ? { true: b, false: p } : { true: p, false: b };
        const backend = new FakeClassifier({ answer: always(dist) });
        const r = classify("s", { q: _binary() }, { classifier: backend });
        await expect(r).rejects.toThrow(SystemOneResponseError);
        await expect(r).rejects.toThrow("The answer for 'q' has an invalid probability.");
      }),
    );
  });

  it("test_an_all_zero_distribution_is_an_error", async () => {
    await fc.assert(
      fc.asyncProperty(labelsArb, async (labels) => {
        const backend = new FakeClassifier({
          answer: always(Object.fromEntries(labels.map((l) => [l, 0.0]))),
        });
        await expect(
          classify("s", { q: _choice(labels) }, { classifier: backend }),
        ).rejects.toThrow("The answer for 'q' is all zeros.");
      }),
    );
  });

  it("test_a_label_that_was_not_offered_is_an_error", async () => {
    await fc.assert(
      fc.asyncProperty(labelsArb, labelsArb, async (offered, returned) => {
        fc.pre([...offered].sort().join() !== [...returned].sort().join());
        const backend = new FakeClassifier({
          answer: always(Object.fromEntries(returned.map((l) => [l, 0.5]))),
        });
        const srt = (xs: string[]) => pyRepr([...xs].sort(compareCodePoints));
        await expect(
          classify("s", { q: _choice(offered) }, { classifier: backend }),
        ).rejects.toThrow(
          `The answer for 'q' has outcomes ${srt(returned)}, expected ${srt(offered)}.`,
        );
      }),
    );
  });

  it("test_no_questions_is_refused_before_any_call", async () => {
    await fc.assert(
      fc.asyncProperty(state, async (s) => {
        const backend = new FakeClassifier();
        const r = classify(s, {}, { classifier: backend });
        await expect(r).rejects.toThrow(ValueError);
        await expect(r).rejects.toThrow("classify() needs at least one question.");
        expect(backend.calls).toEqual([]);
      }),
    );
  });
});

// ── Filling in question kinds a backend lacks ───────────────────────────────

describe("TestMissingKindsAreFilledInOnce", () => {
  it("test_a_score_is_asked_as_a_choice_over_its_levels", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(weight, { minLength: 2, maxLength: 7 }), async (weights) => {
        const backend = new FakeClassifier({
          kinds: ["binary", "choice"],
          answer: always(Object.fromEntries(weights.map((w, i) => [String(i), w]))),
        });
        const levels = weights.map((_, i) => `level ${i}`);
        const resp = await classify("s", { f: _score(levels) }, { classifier: backend });

        const sent = backend.calls[0]?.[1] as Record<string, Question>;
        expect(Object.values(sent).map((q) => q.kind)).toEqual(["choice"]);
        const asked = sent.f as ChoiceQuestion;
        expect([...asked.labels]).toEqual(levels.map((l, i) => [String(i), l]));
        const answer = resp.score("f");
        expect(answer.kind).toBe("score");
        expect(answer.expected).toBeCloseTo(sum(weights.map((w, i) => i * w)) / sum(weights), 9);
        expect(answer.filled_in).toBe(true);
      }),
    );
  });

  it("test_a_choice_is_asked_as_one_binary_per_label", async () => {
    await fc.assert(
      fc.asyncProperty(
        labelsArb,
        fc.array(coarse, { minLength: 6, maxLength: 6 }),
        async (labels, w) => {
          const yes = new Map(labels.map((l, i) => [l, w[i] as number]));
          const answer: AnswerFn = (id) => binaryOf(yes.get(id.split("::")[1] as string) as number);
          const backend = new FakeClassifier({ kinds: ["binary"], answer });
          const team = new ChoiceQuestion({
            instructions: "Which team?",
            labels: new Map(labels.map((l) => [l, `about ${l}`])),
          });
          const resp = await classify("s", { team }, { classifier: backend });

          const sent = backend.calls[0]?.[1] as Record<string, BinaryQuestion>;
          expect(Object.keys(sent)).toEqual(labels.map((l) => `team::${l}`));
          for (const l of labels) {
            expect(sent[`team::${l}`]?.kind).toBe("binary");
            expect(sent[`team::${l}`]?.instructions).toEqual({
              question: "Which team?",
              candidate_answer: l,
              candidate_description: `about ${l}`,
              judge: "Is the candidate answer the correct answer to the question?",
            });
          }
          const got = resp.choice("team");
          expect(got.kind).toBe("choice");
          expect(got.label).toBe(labels[firstArgmax([...yes.values()])]);
          expect(sum(Object.values(got.probabilities))).toBeCloseTo(1, 9);
          expect(got.filled_in).toBe(true);
        },
      ),
    );
  });

  it("test_a_score_on_a_binary_only_backend_goes_through_both_steps", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 7 }), fc.nat(), async (n, k) => {
        const hit = k % n;
        const answer: AnswerFn = (id) => binaryOf(Number(id.split("::")[1]) === hit ? 1 : 0);
        const backend = new FakeClassifier({ kinds: ["binary"], answer });
        const levels = Array.from({ length: n }, (_, i) => `level ${i}`);
        const resp = await classify("s", { f: _score(levels) }, { classifier: backend });
        expect(resp.score("f").expected).toBe(hit);
        expect(resp.score("f").filled_in).toBe(true);
      }),
    );
  });

  it("test_native_answers_are_not_flagged", async () => {
    await fc.assert(
      fc.asyncProperty(kindArb, async (kind) => {
        const backend = new FakeClassifier({ kinds: [kind] });
        const resp = await classify("s", { q: make(kind) }, { classifier: backend });
        expect(resp.answers.q?.filled_in).toBe(false);
      }),
    );
  });

  it("test_a_kind_that_cannot_be_derived_is_refused", async () => {
    const derivable = (kind: QuestionKind, kinds: QuestionKind[]) =>
      kinds.includes(kind) ||
      (kind === "score" && (kinds.includes("choice") || kinds.includes("binary"))) ||
      (kind === "choice" && kinds.includes("binary"));
    await fc.assert(
      fc.asyncProperty(
        fc.subarray<QuestionKind>(["binary", "choice", "score"]),
        kindArb,
        async (kinds, kind) => {
          const backend = new FakeClassifier({ kinds });
          const r = classify("s", { q: make(kind) }, { classifier: backend });
          if (derivable(kind, kinds)) {
            await expect(r).resolves.toBeDefined();
            return;
          }
          await expect(r).rejects.toThrow(SystemOneCapabilityError);
          await expect(r).rejects.toThrow(
            `Backend supports ${pyRepr([...kinds].sort())}; a ${kind} question ('q') cannot be answered or derived from them.`,
          );
          expect(backend.calls).toEqual([]);
        },
      ),
    );
  });
});

describe("TestStateAndBatching", () => {
  it("test_a_text_only_backend_receives_json_text", async () => {
    await fc.assert(
      fc.asyncProperty(fc.dictionary(qid, fc.integer(), { minKeys: 1 }), async (payload) => {
        const backend = new FakeClassifier({ structuredState: false });
        await classify(payload, { q: _binary() }, { classifier: backend });
        const sent = backend.calls[0]?.[0];
        expect(typeof sent).toBe("string");
        expect(JSON.parse(sent as string)).toEqual(payload);
        // Python's json.dumps separators: ", " and ": ".
        for (const [k, v] of Object.entries(payload)) expect(sent).toContain(`"${k}": ${v}`);
      }),
    );
  });

  it("test_a_structured_backend_receives_the_state_unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(state, fc.boolean(), async (payload, structured) => {
        const backend = new FakeClassifier({ structuredState: structured });
        await classify(payload, { q: _binary() }, { classifier: backend });
        // Text state is never re-encoded, whatever the backend accepts.
        if (structured || typeof payload === "string") expect(backend.calls[0]?.[0]).toBe(payload);
      }),
    );
  });

  it("test_questions_beyond_max_questions_go_in_further_calls", async () => {
    await fc.assert(
      fc.asyncProperty(qids(1, 12), fc.integer({ min: 0, max: 5 }), async (ids, max) => {
        const backend = new FakeClassifier({ maxQuestions: max });
        const questions = Object.fromEntries(ids.map((id) => [id, _binary()]));
        const resp = await classify("s", questions, { classifier: backend });
        const expected = max === 0 ? 1 : Math.ceil(ids.length / max);
        expect(backend.calls).toHaveLength(expected);
        expect(backend.calls.flatMap(([, qs]) => Object.keys(qs))).toEqual(ids);
        if (max)
          for (const [, qs] of backend.calls)
            expect(Object.keys(qs).length).toBeLessThanOrEqual(max);
        expect(Object.keys(resp.answers)).toEqual(ids);
      }),
    );
  });
});

describe("TestProvenance", () => {
  it("test_the_response_says_which_backend_and_model_answered", async () => {
    await fc.assert(
      fc.asyncProperty(qid, fc.dictionary(qid, fc.nat()), async (model, usage) => {
        const backend = new FakeClassifier({ model, usage });
        const resp = await classify("s", { q: _binary() }, { classifier: backend });
        expect(resp.provenance.backend).toBe("fake");
        expect(resp.provenance.model).toBe(model);
        expect(resp.provenance.latency_ms).toBeGreaterThanOrEqual(0);
        expect(resp.provenance.usage).toEqual(usage);
      }),
    );
  });
});

// ── The kill switch and the egress check ────────────────────────────────────

describe("TestTheKillSwitch", () => {
  it("test_disabled_refuses_without_calling_the_backend", async () => {
    await fc.assert(
      fc.asyncProperty(qids(), kindArb, async (ids, kind) => {
        settings.systemOneDisabled = true; // useCleanSystemOneState() resets it per test
        const backend = new FakeClassifier();
        const questions = Object.fromEntries(ids.map((id) => [id, make(kind)]));
        const r = classify("s", questions, { classifier: backend });
        await expect(r).rejects.toThrow(SystemOneDisabledError);
        await expect(r).rejects.toThrow(
          "System One classification is disabled (SYSTEM_ONE_DISABLED)",
        );
        expect(backend.calls).toEqual([]);
      }),
    );
  });

  it("test_the_switch_is_read_live", () => {
    expect(systemOneDisabled()).toBe(false);
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 1 }), (flips) => {
        for (const flag of flips) {
          settings.systemOneDisabled = flag;
          expect(systemOneDisabled()).toBe(flag);
        }
      }),
    );
  });
});

describe("TestTheEgressCheck", () => {
  const phiStore = () =>
    new PolicyStore({
      policies: [
        new AccessPolicy({
          name: "phi-stays-local",
          subjects: ["phi"],
          resources: ["system_one:remote:*"],
          effect: "deny",
          denialMessage: "PHI may not leave the host.",
        }),
      ],
    });
  const otherLabels = fc.uniqueArray(fc.stringMatching(/^[a-o][a-z]{1,6}$/), { maxLength: 3 });

  it("test_a_tainted_run_is_denied_a_remote_backend", async () => {
    await fc.assert(
      fc.asyncProperty(qid, otherLabels, qid, async (subject, others, model) => {
        const backend = new FakeClassifier({ egress: "remote", model });
        const ctx = { data_labels: new Set(["phi", ...others]) };
        const err = await useActivePolicy(phiStore(), subject, ctx, () =>
          classify("s", { q: _binary() }, { classifier: backend }).catch((e: unknown) => e),
        );
        expect(err).toBeInstanceOf(SystemOneAccessDeniedError);
        const e = err as SystemOneAccessDeniedError;
        expect(e.message).toBe(
          `Access denied: 'system_one:remote:fake:${model}' is blocked by policy 'phi-stays-local'`,
        );
        expect(e.context).toEqual({
          resource: `system_one:remote:fake:${model}`,
          policy_name: "phi-stays-local",
          denial_message: "PHI may not leave the host.",
        });
        expect(backend.calls).toEqual([]);
      }),
    );
  });

  it("test_the_same_run_may_use_a_local_backend", async () => {
    await fc.assert(
      fc.asyncProperty(qid, otherLabels, async (subject, others) => {
        const backend = new FakeClassifier({ egress: "local" });
        const ctx = { data_labels: new Set(["phi", ...others]) };
        const resp = await useActivePolicy(phiStore(), subject, ctx, () =>
          classify("s", { q: _binary() }, { classifier: backend }),
        );
        expect(Object.keys(resp.answers)).toContain("q");
      }),
    );
  });

  it("test_the_denial_is_a_policy_outcome_not_a_failure", () => {
    fc.assert(
      fc.property(text, fc.option(qid, { nil: null }), text, (resource, policy, msg) => {
        const e = new SystemOneAccessDeniedError(resource, policy, msg);
        expect(e).toBeInstanceOf(PolicyDeniedError);
        expect(isPolicyDenied(e)).toBe(true);
        expect(e).toBeInstanceOf(SystemOneError);
      }),
    );
  });

  it("test_the_resource_names_egress_backend_and_model", async () => {
    await fc.assert(
      fc.asyncProperty(
        qid,
        qid,
        fc.constantFrom("local", "remote"),
        async (model, other, egress) => {
          fc.pre(model !== other);
          const store = new PolicyStore({
            policies: [
              new AccessPolicy({
                name: "no-model",
                subjects: ["*"],
                resources: [`system_one:${egress}:fake:${model}`],
                effect: "deny",
              }),
            ],
          });
          const run = (m: string) =>
            useActivePolicy(store, "agent", { data_labels: new Set() }, () =>
              classify(
                "s",
                { q: _binary() },
                { classifier: new FakeClassifier({ model: m, egress }) },
              ),
            );
          await expect(run(model)).rejects.toThrow(SystemOneAccessDeniedError);
          await expect(run(other)).resolves.toBeDefined();
        },
      ),
    );
  });
});

describe("TestTypedAccessors", () => {
  it("test_each_kind_has_an_accessor", async () => {
    await fc.assert(
      fc.asyncProperty(qids(3, 3), async ([b, c, s]) => {
        const resp = await classify(
          "s",
          { [b as string]: _binary(), [c as string]: _choice(), [s as string]: _score() },
          { classifier: new FakeClassifier() },
        );
        expect(resp.binary(b as string).kind).toBe("binary");
        expect(resp.choice(c as string).kind).toBe("choice");
        expect(resp.score(s as string).kind).toBe("score");
      }),
    );
  });

  it("test_asking_for_the_wrong_kind_is_an_error", async () => {
    await fc.assert(
      fc.asyncProperty(qid, kindArb, async (id, kind) => {
        const resp = await classify(
          "s",
          { [id]: make(kind) },
          { classifier: new FakeClassifier() },
        );
        for (const other of ["binary", "choice", "score"] as const) {
          if (other === kind) continue;
          expect(() => resp[other](id)).toThrow(TypeError);
          expect(() => resp[other](id)).toThrow(
            `Answer '${id}' is a ${kind} answer, not ${other}.`,
          );
        }
      }),
    );
  });
});

describe("TestUsageFlagsSurviveTheLayer", () => {
  it("test_a_boolean_flag_stays_a_boolean", async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat(), fc.boolean(), async (tokens, truncated) => {
        const backend = new FakeClassifier({ usage: { input_tokens: tokens, truncated } });
        const resp = await classify("s", { q: _binary() }, { classifier: backend });
        expect(resp.provenance.usage.truncated).toBe(truncated);
        expect(resp.provenance.usage.input_tokens).toBe(tokens);
      }),
    );
  });

  it("test_a_flag_from_any_batch_is_kept", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ tokens: fc.nat(1000), truncated: fc.boolean() }), {
          minLength: 1,
          maxLength: 6,
        }),
        async (batches) => {
          let call = 0;
          class Mixed extends FakeClassifier {
            override async classify(s: unknown, questions: Record<string, Question>) {
              const raw = await super.classify(s, questions);
              const b = batches[call++] as (typeof batches)[number];
              raw.usage = { input_tokens: b.tokens, truncated: b.truncated };
              return raw;
            }
          }
          const questions = Object.fromEntries(batches.map((_, i) => [`q${i}`, _binary()]));
          const resp = await classify("s", questions, {
            classifier: new Mixed({ maxQuestions: 1 }),
          });
          expect(resp.provenance.usage.truncated).toBe(batches.some((b) => b.truncated));
          expect(resp.provenance.usage.input_tokens).toBe(sum(batches.map((b) => b.tokens)));
        },
      ),
    );
  });
});
