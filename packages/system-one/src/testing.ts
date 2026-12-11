// Port of continuum/system_one/testing.py: a contract suite every System One adapter must pass.
// Shipped so third-party adapters run the same checks as the built-in ones:
//
//   describe("MyBackend", () => {
//     defineSystemOneContract({
//       makeClassifier: () => new MyBackend({ fetch: fakeFetch }),
//       makeFailingClassifier: () => new MyBackend({ fetch: always500 }), // optional
//     });
//   });
//
// The suite checks the adapter directly, not through classify(): the shared layer normalises and
// validates, and running the suite through it would hide exactly the adapter bugs it exists to find.
// `latencyBudgetMs` makes "System One" a checked property rather than a label; remote backends need
// slack for network time.
import { compareCodePoints, pyFixed, pyFloatRepr, pyRepr, pyStr } from "@shyftlabs/continuum-core";
import { it as vitestIt } from "vitest";
import { SystemOneCapabilityError, SystemOneError } from "./exceptions.js";
import { pyInt } from "./layer.js";
import {
  BinaryQuestion,
  ChoiceQuestion,
  type Distribution,
  type Question,
  type QuestionKind,
  ScoreQuestion,
  type State,
  type SystemOneClassifier,
  type SystemOneRawResult,
} from "./types.js";

export const REFERENCE_STATE =
  "The deploy failed twice and customers are seeing 500 errors. Can someone look now?";

const REFERENCE_QUESTIONS: Readonly<Record<string, Question>> = Object.freeze({
  urgent: new BinaryQuestion({ instructions: "Does this message need attention right now?" }),
  team: new ChoiceQuestion({
    instructions: "Which team should handle this message?",
    labels: {
      billing: "Payments, invoices, subscriptions.",
      technical: "Outages, bugs, errors.",
      none: "No listed team fits.",
    },
  }),
  severity: new ScoreQuestion({
    instructions: "How severe is the reported problem?",
    levels: ["Cosmetic.", "Degraded but usable.", "Customers are blocked."],
  }),
});

const TOLERANCE = 1e-3;

/** The suite's defaults (Python `SystemOneContract` class attributes). */
export const SystemOneContract: Readonly<{
  latencyBudgetMs: number;
  latencyRuns: number;
  referenceState: State;
}> = Object.freeze({ latencyBudgetMs: 500.0, latencyRuns: 5, referenceState: REFERENCE_STATE });

/** Options for {@link defineSystemOneContract}. */
export interface SystemOneContractOptions {
  makeClassifier: () => SystemOneClassifier;
  /** A classifier whose backend fails (HTTP error, model error). Optional. */
  makeFailingClassifier?: (() => SystemOneClassifier | null) | null;
  latencyBudgetMs?: number;
  latencyRuns?: number;
  referenceState?: State;
}

/** The test registrar the suite uses (vitest's `it` by default). */
export interface ContractRegistrar {
  it: (name: string, fn: () => Promise<void>) => void;
}

/** Python's AssertionError: a contract check failed. */
class AssertionError extends Error {
  static {
    AssertionError.prototype.name = "AssertionError";
  }
}

function check(condition: unknown, message = ""): asserts condition {
  if (!condition) throw new AssertionError(message);
}

const sorted = (xs: Iterable<unknown>): string =>
  pyRepr([...xs].map(pyStr).sort(compareCodePoints));

const entries = (dist: Distribution): [unknown, unknown][] =>
  dist instanceof Map ? [...dist] : Object.entries(dist);

function outcomes(question: Question): Set<unknown> {
  if (question instanceof BinaryQuestion) return new Set(["true", "false"]);
  if (question instanceof ChoiceQuestion) return new Set(question.labels.keys());
  return new Set((question as ScoreQuestion).levels.map((_, i) => i));
}

const sameSet = (a: Set<unknown>, b: Set<unknown>): boolean =>
  a.size === b.size && [...a].every((x) => b.has(x));

function supported(classifier: SystemOneClassifier): Record<string, Question> {
  const kinds = classifier.capabilities.question_types;
  return Object.fromEntries(
    Object.entries(REFERENCE_QUESTIONS).filter(([, q]) => kinds.has(q.kind)),
  );
}

async function ask(
  classifier: SystemOneClassifier,
  referenceState: State,
): Promise<[Record<string, Question>, SystemOneRawResult]> {
  const questions = supported(classifier);
  let state = referenceState;
  if (!classifier.capabilities.structured_state && typeof state !== "string") {
    state = pyRepr(state);
  }
  return [questions, await classifier.classify(state, questions)];
}

/** `test_declares_capabilities`. */
export async function checkDeclaresCapabilities(classifier: SystemOneClassifier): Promise<void> {
  const caps = classifier.capabilities;
  check(caps.question_types.size > 0, "a backend must support at least one question kind");
  const known: ReadonlySet<string> = new Set(["binary", "choice", "score"]);
  check([...caps.question_types].every((k) => known.has(k)));
  check(caps.egress === "remote" || caps.egress === "local");
}

/** `test_names_itself`. */
export async function checkNamesItself(classifier: SystemOneClassifier): Promise<void> {
  check(typeof classifier.name === "string" && classifier.name);
  check(typeof classifier.model === "string" && classifier.model);
}

/** `test_answer_keys_match_question_ids`. */
export async function checkAnswerKeysMatchQuestionIds(
  classifier: SystemOneClassifier,
  referenceState: State = REFERENCE_STATE,
): Promise<void> {
  const [questions, raw] = await ask(classifier, referenceState);
  const answered = Object.keys(raw.distributions);
  const asked = Object.keys(questions);
  check(
    sameSet(new Set(answered), new Set(asked)),
    `answered ${sorted(answered)}, asked ${sorted(asked)}`,
  );
}

/** `test_probabilities_are_in_range_and_sum_to_one`. */
export async function checkProbabilitiesAreInRangeAndSumToOne(
  classifier: SystemOneClassifier,
  referenceState: State = REFERENCE_STATE,
): Promise<void> {
  const [questions, raw] = await ask(classifier, referenceState);
  for (const [qid, question] of Object.entries(questions)) {
    const dist = entries(raw.distributions[qid] as Distribution);
    const keys = new Set(dist.map(([k]) => (question instanceof ScoreQuestion ? pyInt(k) : k)));
    check(
      sameSet(keys, outcomes(question)),
      `'${qid}' has outcomes ${sorted(dist.map(([k]) => k))}`,
    );
    let total = 0;
    for (const [, v] of dist) {
      const p = typeof v === "boolean" ? +v : v;
      check(typeof p === "number" && Number.isFinite(p), `'${qid}': ${pyRepr(v)}`);
      check(p >= 0.0 && p <= 1.0, `'${qid}' has probability ${pyStr(v)}`);
      total += p;
    }
    check(Math.abs(total - 1.0) <= TOLERANCE, `'${qid}' sums to ${pyFloatRepr(total)}`);
  }
}

/** `test_undeclared_kinds_are_refused`. */
export async function checkUndeclaredKindsAreRefused(
  classifier: SystemOneClassifier,
  referenceState: State = REFERENCE_STATE,
): Promise<void> {
  const kinds: ReadonlySet<QuestionKind> = classifier.capabilities.question_types;
  for (const [qid, question] of Object.entries(REFERENCE_QUESTIONS)) {
    if (kinds.has(question.kind)) continue;
    try {
      await classifier.classify(referenceState, { [qid]: question });
    } catch (e) {
      if (e instanceof SystemOneCapabilityError) continue;
      throw e;
    }
    throw new AssertionError(
      `backend declares ${sorted(kinds)} but answered a ${question.kind} question`,
    );
  }
}

/** `test_failures_map_to_continuum_exceptions`; passes when there is no failing classifier. */
export async function checkFailuresMapToContinuumExceptions(
  classifier: SystemOneClassifier | null | undefined,
  referenceState: State = REFERENCE_STATE,
): Promise<void> {
  if (classifier == null) return;
  try {
    await classifier.classify(referenceState, supported(classifier));
  } catch (e) {
    if (e instanceof SystemOneError) return;
    const name = (e as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof e;
    throw new AssertionError(`backend raised ${name}, not a SystemOneError subclass`, {
      cause: e,
    });
  }
  throw new AssertionError("the failing backend did not raise");
}

/** `test_meets_its_latency_budget`: the p95 of `latencyRuns` calls is within the budget. */
export async function checkMeetsItsLatencyBudget(
  classifier: SystemOneClassifier,
  options: { latencyBudgetMs?: number; latencyRuns?: number; referenceState?: State } = {},
): Promise<void> {
  const budget = options.latencyBudgetMs ?? SystemOneContract.latencyBudgetMs;
  const runs = options.latencyRuns ?? SystemOneContract.latencyRuns;
  const timings: number[] = [];
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    await ask(classifier, options.referenceState ?? REFERENCE_STATE);
    timings.push(performance.now() - started);
  }
  timings.sort((a, b) => a - b);
  const p95 = timings[Math.min(timings.length - 1, Math.ceil(0.95 * timings.length) - 1)] ?? 0;
  check(p95 <= budget, `p95 ${pyFixed(p95, 1)} ms exceeds the ${pyFloatRepr(budget)} ms budget`);
}

/**
 * Register the seven contract tests, with Python's test names, in the current `describe` block.
 * `t` defaults to vitest's `it`.
 */
export function defineSystemOneContract(
  options: SystemOneContractOptions,
  t: ContractRegistrar = { it: vitestIt },
): void {
  const { makeClassifier, makeFailingClassifier } = options;
  const state = options.referenceState ?? SystemOneContract.referenceState;
  t.it("test_declares_capabilities", () => checkDeclaresCapabilities(makeClassifier()));
  t.it("test_names_itself", () => checkNamesItself(makeClassifier()));
  t.it("test_answer_keys_match_question_ids", () =>
    checkAnswerKeysMatchQuestionIds(makeClassifier(), state),
  );
  t.it("test_probabilities_are_in_range_and_sum_to_one", () =>
    checkProbabilitiesAreInRangeAndSumToOne(makeClassifier(), state),
  );
  t.it("test_undeclared_kinds_are_refused", () =>
    checkUndeclaredKindsAreRefused(makeClassifier(), state),
  );
  t.it("test_failures_map_to_continuum_exceptions", () =>
    checkFailuresMapToContinuumExceptions(makeFailingClassifier?.() ?? null, state),
  );
  t.it("test_meets_its_latency_budget", () =>
    checkMeetsItsLatencyBudget(makeClassifier(), {
      latencyBudgetMs: options.latencyBudgetMs,
      latencyRuns: options.latencyRuns,
      referenceState: state,
    }),
  );
}
