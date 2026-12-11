# SPIKE-2: DeepEval TS for `@shyftlabs/continuum-evaluation`

Date: 2026-12-10. Question: does the TypeScript `deepeval` npm package cover what Continuum's
`evaluation/` module uses from Python deepeval (and ragas), and do the dataset builders need the Synthesizer?

**Verdict: yes, go.** All 8 metrics exist with the same options (camelCase). Neither dataset builder uses the
Synthesizer. Pin `deepeval@0.9.26`. Spec 07 needs three corrections (see "Effect on 07-WP8 / 07-WP9").

Evidence: `spikes/deepeval-ts/` (own `package.json`, installed with `pnpm install --ignore-workspace`).

```
cd spikes/deepeval-ts
pnpm install --ignore-workspace
pnpm exec tsc -p .                                # typecheck: exit 0
DEEPEVAL_TELEMETRY_OPT_OUT=1 node construct-metrics.ts   # all "ok", exit 0
```

`construct-metrics.ts` builds each metric with Continuum's options and checks `name`, `threshold`,
`strictMode`, `measure`, `isSuccessful`. It also runs `ToxicityMetric.measure()` on 50 generated verdict sets
through an offline mock judge (a `DeepEvalBaseLLM` subclass, so no API key and no network), and checks that
`HallucinationMetric` rejects Continuum's test case. Python comparisons were made against the deepeval 4.3.3
wheel (the latest; `pyproject.toml` only says `deepeval>=1.0.0`), unpacked under `.cache/` and read, not run.

## 1. What Continuum's Python uses

`reference/continuum-python/src/continuum/evaluation/`:

| File | deepeval / ragas symbols and options |
|---|---|
| `deepeval_eval.py` | `deepeval.evaluate(test_cases=[...], metrics=..., display_config=DisplayConfig(print_results=False, show_indicator=False))`; `deepeval.test_case.LLMTestCase(input, actual_output, expected_output, retrieval_context)`; result `test_results[0].metrics_data[*].{name, score, success, reason}`; per metric `getattr(metric, "name", type(metric).__name__)`, `metric.threshold`. The docstring lists the 8 metrics (users pass instances in); the code imports none of them. |
| `build_golden_dataset.py`, `generate_eval_dataset.py` (`run_deepeval`) | `AnswerRelevancyMetric(threshold=0.7)`, `FaithfulnessMetric(threshold=0.7)`, `GEval(name="TaxAccuracy", criteria=..., evaluation_params=[LLMTestCaseParams.INPUT, LLMTestCaseParams.ACTUAL_OUTPUT], threshold=0.7)` |
| `ragas_eval.py` | `ragas.evaluate(dataset, metrics)`, `datasets.Dataset.from_dict`, `ragas.llms.LangchainLLMWrapper`, `ragas.embeddings.LangchainEmbeddingsWrapper`, `langchain_openai.ChatOpenAI(model="gpt-4o-mini", temperature=0)`, `OpenAIEmbeddings(model="text-embedding-3-small")`, singletons `faithfulness`, `answer_relevancy`, `context_precision`, `context_recall`; `result.to_pandas()` |
| `build_golden_dataset.py` (Q&A generation) | `openai.OpenAI().chat.completions.create(model="gpt-4o-mini", response_format={"type":"json_object"}, temperature, timeout=30)`; no deepeval |
| `generate_eval_dataset.py` (questions) | string templates + seeded `random`; no LLM, no deepeval |

Options named in the task (`threshold`, `model`, `include_reason`, `strict_mode`, GEval
`evaluation_params`/`criteria`) are the public surface users pass through `DeepEvalEvaluator(metrics=[...])`;
Continuum itself only sets `threshold`, `name`, `criteria`, `evaluation_params`.

## 2. Per-metric table (deepeval npm 0.9.26)

All are exported from `deepeval/metrics` (also from the root). Every one accepts `threshold`, `model`
(`DeepEvalBaseLLM | string`), `strictMode`, `verboseMode`, `showIndicator`, `flaky`, `evaluationTemplate`;
all but GEval accept `includeReason`, `evalMode`, `systemOneModel`. Python's `async_mode` has no TS
counterpart (TS is always async; irrelevant to Continuum).

| Metric | Present | Constructor parity (Python → TS) | `name` (TS getter = Python `__name__`) | Gaps |
|---|---|---|---|---|
| AnswerRelevancyMetric | yes | `threshold, model, include_reason, strict_mode` → `{threshold, model, includeReason, strictMode}`; defaults `includeReason=true`, `strictMode=false` checked | `Answer Relevancy` | none |
| FaithfulnessMetric | yes | same + `truths_extraction_limit`, `penalize_ambiguous_claims` → `truthsExtractionLimit`, `penalizeAmbiguousClaims` | `Faithfulness` | none |
| ContextualPrecisionMetric | yes | same as AnswerRelevancy | `Contextual Precision` | needs `expectedOutput` + `retrievalContext` (as Python) |
| ContextualRecallMetric | yes | same | `Contextual Recall` | needs `expectedOutput` + `retrievalContext` (as Python) |
| ContextualRelevancyMetric | yes | same | `Contextual Relevancy` | none |
| HallucinationMetric | yes | same | `Hallucination` | requires `context`, which Continuum never sets (it sets `retrieval_context` only), so it fails in **both** languages; TS throws, checked. Score direction: 1 = pass, `strictMode` → threshold 1, same as Python 4.x (TS prints a one-time notice about the change). |
| ToxicityMetric | yes | same | `Toxicity` | direction as Hallucination: score = share of non-toxic verdicts, success = `score >= threshold`; checked on 50 generated cases. Python deepeval < 4 had the inverse direction; Continuum's `>=1.0.0` pin allows either. |
| GEval | yes | `name, criteria, evaluation_params=[LLMTestCaseParams.INPUT, ACTUAL_OUTPUT], threshold, model, strict_mode` → `{name, criteria, evaluationParams: [SingleTurnParams.INPUT, SingleTurnParams.ACTUAL_OUTPUT], threshold, model, strictMode}`; also `evaluationSteps`, `rubric`, `topLogprobs` | `TaxAccuracy [GEval]` (`includeGEvalSuffix` default true, as Python) | no `includeReason` option in either language; enum is `SingleTurnParams` (Python 4.x also renamed it; `LLMTestCaseParams` is the old alias) |

Base class: `score`, `success`, `reason`, `threshold`, `error`, `isSuccessful()`, `measure(testCase)` all
present. `LLMTestCase({input, actualOutput, expectedOutput, context, retrievalContext})` from
`deepeval/test-case`. Bulk `evaluate()` also exists in TS, but spec 07 already chose per-metric `measure()`.
`EvaluationDataset` and `Golden` exist (`deepeval/dataset`); no `Synthesizer` class anywhere in the package
(only telemetry enum names).

## 3. Synthesizer verdict per dataset builder

| Builder | Uses Synthesizer? | How it makes data | TS approach |
|---|---|---|---|
| `build_golden_dataset.py` | **No** | psql sample → one `gpt-4o-mini` chat call per document (`response_format=json_object`) → RAG API → `EvalCase` | `openai` npm with the same parameters, as spec 07 already says. No deepeval involvement. |
| `generate_eval_dataset.py` | **No** | CSV + psql sample → string-template questions with seeded RNG → RAG API → `EvalCase` | plain TS (`mulberry32`), as spec 07 says. |

Neither imports `deepeval.synthesizer` or `deepeval.dataset`; deepeval appears only in `run_deepeval` (the
3 metrics above). The missing TS Synthesizer does not block anything.

## 4. Findings that change the port

1. **Python's name lookup never matches.** `DeepEvalEvaluator` indexes results by `metrics_data.name`, which
   deepeval fills from `metric.__name__` (`"Answer Relevancy"`, `"TaxAccuracy [GEval]"`), but looks each
   metric up by `getattr(metric, "name", type(metric).__name__)`, which is the class name
   (`"AnswerRelevancyMetric"`) for built-ins and the bare name (`"TaxAccuracy"`) for GEval. So with deepeval
   4.x every score is the fallback: `criterion = <class name or bare GEval name>`, `score 0.0`,
   `passed False`, `reasoning ""`. Verified the `getattr` fallback with a stand-in class; no Python test
   covers this path. In TS, `metric.name` is the display name, so a direct port silently "fixes" it.
   Recommendation: keep the TS behaviour correct (criterion = `metric.name`, real scores) and record it as a
   written parity exception; replicating a zero-score bug has no user value.
2. **Indicator output.** Python silences progress via `DisplayConfig(show_indicator=False)`; with per-metric
   `measure()` TS has no such switch, and metrics print a progress bar unless built with
   `showIndicator: false`. `DeepEvalEvaluator` cannot change user-built metrics, so set
   `metric.showIndicator = false` before `measure()` (public field) to match Python's silence.
3. **Telemetry.** deepeval npm sends PostHog telemetry unless `DEEPEVAL_TELEMETRY_OPT_OUT=1` (same as Python).
   Document it; tests set it.

## 5. Version to pin

- `deepeval@0.9.26` (published 2026-11-11, latest, older than the 2026-11-26 cut-off). CommonJS with an
  `exports` map; works from ESM via named imports (checked on Node 24). `engines.node >= 22`. Node only:
  depends on OpenTelemetry, posthog-node, ora, axios, so it stays an optional peer and is never imported by
  the package root (spec 07 already does this via the `./deepeval` and `./ragas` subpaths).
- Peer range for `@shyftlabs/continuum-evaluation`: `"deepeval": ">=0.9.26 <0.10"` (0.x minors may break).
- Installed size 3.8 MB with `auto-install-peers=false` (provider SDKs such as `@anthropic-ai/sdk`,
  `ollama`, `ai`, `@langchain/core` are its optional peers; OpenAI is a direct dependency).

## 6. Effect on 07-WP8 / 07-WP9

- **07-WP8 (DeepEval + RAGAS-on-deepeval): unblocked, scope unchanged.** Edits to its spec rows:
  - "deepeval npm 0.9.x" → pin `0.9.26`, peer `>=0.9.26 <0.10`.
  - `LLMTestCaseParams` → `SingleTurnParams` in examples and docs.
  - Add finding 1 as a parity exception (criterion = `metric.name`, scores are real) and a mocked test for it.
  - Add finding 2 (`showIndicator = false` before `measure()`).
  - RAGAS mapping (faithfulness/answer_relevancy/context_precision/context_recall → the 4 deepeval metrics
    with `{model: 'gpt-4o-mini', threshold}`) is confirmed constructible.
  - The "47 of 49 metrics" note in spec 07 is not needed for Continuum: all 8 it names are present.
- **07-WP9 (dataset scripts): no Synthesizer work.** The scripts' only deepeval use is `runDeepeval`, which
  goes through WP8's `DeepEvalEvaluator`; Q&A generation uses the `openai` npm package directly. WP9 depends
  on WP8 only for `runDeepeval`/`runRagas`.
- No new risk; drop "DeepEval TS lacks Synthesizer" from the risk register.

## 7. Not done

- No live judge call (no API key used); `measure()` was exercised only through the mock judge for Toxicity.
  Numeric agreement between deepeval TS and Python on the same prompts is left to WP8's opt-in live test.
- Older Python deepeval (1.x to 3.x, allowed by `>=1.0.0`) was not installed; the direction change in
  Toxicity/Hallucination means scores from those versions are not comparable.
