// Ported from tests/integration/test_system_one_live.py @ continuum 2.1.0 (fa2f7de)
// Live System One backends: local NLI, and Jev when a key is set. Opt-in, because each needs
// something unit tests must not: the local run downloads a model on first use (~0.5 GB) and the
// Jev runs spend API credit.
//
//   SYSTEM_ONE_LIVE_LOCAL=1  pnpm exec vitest run --project integration system-one-live
//   TYPESAFE_API_KEY=...     (Jev)      OPENROUTER_API_KEY=...  (Jev through OpenRouter)
//
// Each backend runs the shipped contract suite for real (including its latency budget), plus a few
// judgements whose right answer is not in doubt. Laya and Laya-MLX are not ported (out of scope by
// owner decision, 2026-12-10); their live classes are parity exceptions.
import { beforeEach, describe, expect, it } from "vitest";
import { JevClassifier, JevOpenRouterClassifier } from "../../src/backends/jev.js";
import { LocalNLIClassifier } from "../../src/backends/local-nli.js";
import {
  type BinaryAnswer,
  BinaryQuestion,
  type ChoiceAnswer,
  ChoiceQuestion,
  classify,
  type ScoreAnswer,
  ScoreQuestion,
  type SystemOneClassifier,
} from "../../src/index.js";
import { type ContractRegistrar, defineSystemOneContract } from "../../src/testing.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";

useCleanSystemOneState();

const env = process.env;
const LOCAL_MODEL = env.SYSTEM_ONE_LIVE_LOCAL_MODEL ?? "cross-encoder/nli-deberta-v3-small";

// One loaded model for the whole module: loading per test would measure loading, not classifying.
let localBackend: LocalNLIClassifier | null = null;
const local = (): LocalNLIClassifier => {
  localBackend ??= new LocalNLIClassifier({ model: LOCAL_MODEL });
  return localBackend;
};

/** vitest `it`, warming the model before the latency test: the budget is for answering. */
const warmBeforeLatency = (warm: () => SystemOneClassifier): ContractRegistrar => ({
  it: (name, fn) =>
    it(
      name,
      name === "test_meets_its_latency_budget"
        ? async () => {
            await warm().classify("warm up", {
              q: new BinaryQuestion({ instructions: "x." }),
            });
            await fn();
          }
        : fn,
    ),
});

/** Skip every test of the enclosing describe unless `enabled`; tests stay listed for parity. */
const gate = (enabled: boolean, reason: string): void =>
  beforeEach((ctx) => {
    if (!enabled) ctx.skip(reason);
  });

async function judgements(classifier: SystemOneClassifier): Promise<void> {
  const urgent = new BinaryQuestion({
    instructions: "Does this message need attention right now?",
    true_criteria: "Customers are affected right now.",
    false_criteria: "Nothing is broken.",
  });
  const team = new ChoiceQuestion({
    instructions: "Which team should handle this message?",
    labels: {
      billing: "This message is about a payment or an invoice.",
      technical: "This message is about a software error or an outage.",
    },
  });
  const severity = new ScoreQuestion({
    instructions: "How severe is the problem?",
    levels: [
      "There is no problem.",
      "Something is slightly inconvenient.",
      "Customers cannot use the product at all.",
    ],
  });
  const questions = { urgent, team, severity };
  const outage = await classify(
    "Production is down and every customer is getting 500 errors.",
    questions,
    { classifier },
  );
  const thanks = await classify(
    "Thanks for sorting out my invoice last week, all good now.",
    questions,
    { classifier },
  );
  const a = <T>(r: typeof outage, k: string): T => r.answers[k] as T;

  expect(a<BinaryAnswer>(outage, "urgent").probability).toBeGreaterThan(
    a<BinaryAnswer>(thanks, "urgent").probability,
  );
  expect(a<ChoiceAnswer>(outage, "team").label).toBe("technical");
  expect(a<ChoiceAnswer>(thanks, "team").label).toBe("billing");
  expect(a<ScoreAnswer>(outage, "severity").expected).toBeGreaterThan(
    a<ScoreAnswer>(thanks, "severity").expected,
  );
}

describe("TestLocalNLILive", () => {
  gate(
    env.SYSTEM_ONE_LIVE_LOCAL === "1",
    "set SYSTEM_ONE_LIVE_LOCAL=1 to download and run the local NLI model",
  );
  defineSystemOneContract(
    { latencyBudgetMs: 1000.0, makeClassifier: local }, // CPU, small DeBERTa, one batch
    warmBeforeLatency(local),
  );
  it("test_judgements_whose_answer_is_not_in_doubt", () => judgements(local()));
});

describe("TestJevLive", () => {
  gate(!!env.TYPESAFE_API_KEY, "set TYPESAFE_API_KEY to call Jev");
  const make = () => new JevClassifier({ model: env.SYSTEM_ONE_LIVE_JEV_MODEL ?? "jev-latest" });
  defineSystemOneContract({ latencyBudgetMs: 3000.0, makeClassifier: make }); // remote
  it("test_judgements_whose_answer_is_not_in_doubt", () => judgements(make()));
});

describe("TestJevOpenRouterLive", () => {
  gate(!!env.OPENROUTER_API_KEY, "set OPENROUTER_API_KEY to call Jev via OpenRouter");
  const make = () =>
    new JevOpenRouterClassifier({
      model: env.SYSTEM_ONE_LIVE_OPENROUTER_MODEL ?? "typesafe/jev-1.13",
    });
  defineSystemOneContract({ latencyBudgetMs: 3000.0, makeClassifier: make }); // via OpenRouter
  it("test_judgements_whose_answer_is_not_in_doubt", () => judgements(make()));
});
