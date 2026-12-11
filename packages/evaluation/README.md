# @shyftlabs/continuum-evaluation

Evaluation for Continuum agents (port of `continuum.evaluation`).

```bash
npm install @shyftlabs/continuum-evaluation          # + deepeval for the optional metrics
```


- `EvalCase`, `CriterionScore`, `EvalResult`, `EvalStatus`: the evaluation data model. Fields keep
  their snake_case names (`case_id`, `overall_score`, ...) because results are shared with Python
  and Langfuse.
- `EvaluatorAgent` / `createEvaluatorAgent`: an LLM-as-judge agent that makes one LLM call per
  criterion. Call `evaluate(case, responseText)` directly, or run it as a workflow agent through
  `AgentRunner` with a JSON input `{"case": ..., "agent_response": ...}`.
- `LangfuseDatasetClient`: dataset create/ensure, case upload, run linking, score upload and case
  fetch, through the observability Langfuse client. All methods are async.

```ts
import { EvalCase, EvaluatorAgent } from "@shyftlabs/continuum-evaluation";

const judge = new EvaluatorAgent({ name: "judge", criteria: ["correctness", "conciseness"] });
const result = await judge.evaluate(
  new EvalCase({ input_text: "What is AI?", expected_output: "..." }),
  "AI is ...",
);
console.log(result.overall_score, result.overall_passed);
```

One known difference from Python: a whole-number score serialises as `1` in JSON, where Python
writes `1.0`.

## Optional evaluators (`deepeval` peer)

`DeepEvalEvaluator` (`@shyftlabs/continuum-evaluation/deepeval`) and `RagasEvaluator`
(`@shyftlabs/continuum-evaluation/ragas`) need `npm install deepeval` (0.9.x). The package root never imports
it. Set `DEEPEVAL_TELEMETRY_OPT_OUT=1` to turn off deepeval's telemetry.

```ts
import { AnswerRelevancyMetric, GEval } from "deepeval/metrics";
import { SingleTurnParams } from "deepeval/test-case";
import { EvalCase } from "@shyftlabs/continuum-evaluation";
import { DeepEvalEvaluator } from "@shyftlabs/continuum-evaluation/deepeval";

const evaluator = await DeepEvalEvaluator.create({
  metrics: [
    new AnswerRelevancyMetric({ threshold: 0.7 }),
    new GEval({
      name: "Conciseness",
      criteria: "The response should be concise and avoid unnecessary filler.",
      evaluationParams: [SingleTurnParams.ACTUAL_OUTPUT],
    }),
  ],
});
const result = await evaluator.evaluate(new EvalCase({ input_text: "What is Python?" }), "...");
```

Differences from Python:

- `DeepEvalEvaluator` runs each metric's `measure()` in turn and sets `showIndicator = false` on
  it first. Any failure makes the whole result `error`.
- The criterion is the metric's display name (`"Answer Relevancy"`, `"Conciseness [GEval]"`) and
  the score is the real one. Python looks results up by the class name, misses, and reports 0.
- RAGAS has no JS port: `RagasEvaluator` maps `faithfulness`, `answer_relevancy`,
  `context_precision` and `context_recall` to the deepeval Faithfulness, Answer Relevancy,
  Contextual Precision and Contextual Recall metrics (judge `gpt-4o-mini`). Criterion names stay
  the RAGAS names, but the numbers differ from Python RAGAS. `ragasLlm` and `ragasEmbeddings` are
  accepted and ignored.


Docs: [features.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/features.md). Licensed under the Apache License, Version 2.0.
