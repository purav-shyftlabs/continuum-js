// Port of continuum/system_one/layer.py: classify(), the shared layer every seam calls.
// Between a seam's typed questions and a backend's raw distributions it applies the kill switch,
// the egress policy check, fills in question kinds the backend lacks (score -> choice -> binaries,
// flagged filled_in), sends JSON state as text to text-only backends, and validates and
// normalises every distribution. Confidence is the backend's own, passed through.
import {
  compareCodePoints,
  pyJsonDumps,
  pyRepr,
  pyStr,
  resolveActivePolicy,
  settings,
} from "@shyftlabs/continuum-core";
import {
  SystemOneAccessDeniedError,
  SystemOneCapabilityError,
  SystemOneDisabledError,
  SystemOneResponseError,
} from "./exceptions.js";
import { resolveClassifier } from "./registry.js";
import {
  type Answer,
  BinaryAnswer,
  BinaryQuestion,
  ChoiceAnswer,
  ChoiceQuestion,
  type Distribution,
  Provenance,
  type Question,
  type QuestionKind,
  ScoreAnswer,
  ScoreQuestion,
  type State,
  type SystemOneClassifier,
  SystemOneResponse,
  ValueError,
} from "./types.js";

// Separates a question ID from the label or level a filled-in sub-question stands for:
// "team::billing", "frustration::2".
const SUB = "::";

type Dist = Map<unknown, unknown>;

/** Is the global kill switch on? Read live, so flipping it needs no restart. */
export function systemOneDisabled(): boolean {
  return Boolean(settings.systemOneDisabled);
}

/** The policy resource a call to `classifier` is checked against. */
export function egressResource(classifier: SystemOneClassifier): string {
  return `system_one:${classifier.capabilities.egress}:${classifier.name}:${classifier.model}`;
}

/**
 * Ask `questions` about `state` and return validated answers. `classifier` is used as given;
 * otherwise `spec` (e.g. "jev:jev-latest") is resolved, and with neither, the container/settings
 * default is. Throws a SystemOneError subclass whenever no trusted answer exists.
 */
export async function classify(
  state: State,
  questions: Record<string, Question>,
  options: { classifier?: SystemOneClassifier | null; spec?: string | null } = {},
): Promise<SystemOneResponse> {
  const asked = Object.entries(questions);
  if (asked.length === 0) throw new ValueError("classify() needs at least one question.");
  if (systemOneDisabled()) throw new SystemOneDisabledError();

  const classifier = options.classifier ?? resolveClassifier(options.spec);
  enforceEgress(classifier);

  const caps = classifier.capabilities;
  const kinds = caps.question_types;
  // A Map, as Python's dict.update: a derived key equal to an asked ID overwrites it in place.
  const wire: Wire = [...new Map(asked.flatMap(([qid, q]) => plan(qid, q, kinds)))];

  const sentState =
    !caps.structured_state && typeof state !== "string"
      ? pyJsonDumps(state, { ensureAscii: false, default: pyStr })
      : state;

  const started = performance.now();
  const distributions = new Map<string, Distribution>();
  const rawConfidence = new Map<string, number>();
  const usage: Record<string, unknown> = {};
  let model = "";
  for (const batch of batches(wire, caps.max_questions)) {
    const raw = await classifier.classify(sentState, Object.fromEntries(batch));
    for (const [k, v] of Object.entries(raw.distributions)) distributions.set(k, v);
    for (const [k, v] of Object.entries(raw.raw_confidence ?? {})) rawConfidence.set(k, v);
    mergeUsage(usage, raw.usage ?? {});
    model = raw.model || model;
  }
  const latencyMs = performance.now() - started;

  const answers = Object.fromEntries(
    asked.map(([qid, q]) => [qid, answer(qid, q, kinds, distributions, rawConfidence)]),
  );
  return new SystemOneResponse({
    answers,
    provenance: new Provenance({
      backend: classifier.name,
      model: model || classifier.model,
      latency_ms: latencyMs,
      usage,
    }),
  });
}

// ── Egress ───────────────────────────────────────────────────────────────────

function enforceEgress(classifier: SystemOneClassifier): void {
  const [store, subject, labels] = resolveActivePolicy(null, null, null);
  if (store === null || subject === null) return;
  const resource = egressResource(classifier);
  // A bare subject (not a list) when the run carries no labels, as in Python.
  const subjects = labels?.size ? [subject, ...[...labels].sort(compareCodePoints)] : subject;
  const decision = store.check(subjects, resource);
  if (!decision.allowed) {
    throw new SystemOneAccessDeniedError(resource, decision.policyName, decision.denialMessage);
  }
}

// ── Planning: which questions actually go to the backend ─────────────────────

type Wire = [string, Question][];

function plan(qid: string, question: Question, kinds: ReadonlySet<QuestionKind>): Wire {
  if (kinds.has(question.kind)) return [[qid, question]];
  if (question instanceof ScoreQuestion) {
    const asChoice = scoreAsChoice(question);
    if (kinds.has("choice")) return [[qid, asChoice]];
    if (kinds.has("binary")) return choiceAsBinaries(qid, asChoice);
  }
  if (question instanceof ChoiceQuestion && kinds.has("binary")) {
    return choiceAsBinaries(qid, question);
  }
  throw new SystemOneCapabilityError(
    `Backend supports ${pyRepr([...kinds].sort(compareCodePoints))}; a ${question.kind} ` +
      `question ('${qid}') cannot be answered or derived from them.`,
  );
}

function scoreAsChoice(question: ScoreQuestion): ChoiceQuestion {
  return new ChoiceQuestion({
    instructions: question.instructions,
    labels: new Map(question.levels.map((level, i) => [String(i), level])),
  });
}

function choiceAsBinaries(qid: string, question: ChoiceQuestion): Wire {
  return question.labelEntries().map(([label, description]) => [
    `${qid}${SUB}${label}`,
    new BinaryQuestion({
      instructions: {
        question: question.instructions,
        candidate_answer: label,
        candidate_description: description,
        judge: "Is the candidate answer the correct answer to the question?",
      },
    }),
  ]);
}

function batches(wire: Wire, maxQuestions: number | null): Wire[] {
  if (!maxQuestions || wire.length <= maxQuestions) return [wire];
  const out: Wire[] = [];
  for (let i = 0; i < wire.length; i += maxQuestions) out.push(wire.slice(i, i + maxQuestions));
  return out;
}

const isNumber = (v: unknown): v is number | boolean =>
  typeof v === "number" || typeof v === "boolean";

/**
 * Add counts across batches; keep flags as flags, true if any batch set one. Booleans are checked
 * first: summing them turned a backend's `truncated: true` into `truncated: 1`.
 */
function mergeUsage(total: Record<string, unknown>, part: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(part)) {
    const prev = Object.hasOwn(total, key) ? total[key] : undefined;
    if (typeof value === "boolean") total[key] = Boolean(prev ?? false) || value;
    else if (typeof value === "number" && (prev === undefined || isNumber(prev))) {
      total[key] = Number(prev ?? 0) + value;
    } else total[key] = value;
  }
}

// ── Answers: validate, normalise, pass the backend's confidence through ──────

function answer(
  qid: string,
  question: Question,
  kinds: ReadonlySet<QuestionKind>,
  distributions: Map<string, Distribution>,
  rawConfidence: Map<string, number>,
): Answer {
  const filled = !kinds.has(question.kind);
  const confidence = filled ? null : (rawConfidence.get(qid) ?? null);

  if (question instanceof BinaryQuestion) {
    const dist = normalise(qid, get(qid, distributions), new Set(["true", "false"]));
    return new BinaryAnswer({ probability: dist.get("true") as number, confidence });
  }

  if (question instanceof ChoiceQuestion) {
    const dist = choiceDistribution(qid, question, kinds, distributions);
    let label: unknown;
    let best = Number.NEGATIVE_INFINITY;
    for (const [k, p] of dist) {
      if (p > best) [label, best] = [k, p];
    }
    return new ChoiceAnswer({
      label: label as string,
      probabilities: Object.fromEntries(dist),
      confidence,
      filled_in: filled,
    });
  }

  let byLevel: Map<number, number>;
  if (kinds.has("score")) {
    const levels = new Set(question.levels.map((_, i) => i));
    byLevel = normalise(qid, intKeys(qid, get(qid, distributions)), levels) as Map<number, number>;
  } else {
    const byLabel = choiceDistribution(qid, scoreAsChoice(question), kinds, distributions);
    byLevel = new Map([...byLabel].map(([label, p]) => [pyInt(label), p]));
  }
  // p is always a float here, so every product takes Python's float path.
  const expected = pySum(
    [...byLevel].map(([level, p]) => level * p),
    () => false,
  );
  return new ScoreAnswer({
    expected,
    probabilities: Object.fromEntries(byLevel),
    confidence,
    filled_in: filled,
  });
}

function choiceDistribution(
  qid: string,
  question: ChoiceQuestion,
  kinds: ReadonlySet<QuestionKind>,
  distributions: Map<string, Distribution>,
): Map<unknown, number> {
  const labels = new Set<unknown>(question.labels.keys());
  if (kinds.has("choice")) return normalise(qid, get(qid, distributions), labels);
  // Derived from one binary per label: each label's P(true), renormalised.
  const yes: Dist = new Map();
  for (const label of question.labels.keys()) {
    const sub = `${qid}${SUB}${label}`;
    yes.set(label, normalise(sub, get(sub, distributions), new Set(["true", "false"])).get("true"));
  }
  return normalise(qid, yes, labels, true);
}

function get(qid: string, distributions: Map<string, Distribution>): Dist {
  const dist = distributions.get(qid);
  if (dist === undefined) {
    throw new SystemOneResponseError(`The backend returned no answer for '${qid}'.`);
  }
  return dist instanceof Map ? new Map(dist) : new Map(Object.entries(dist));
}

/** Python `int(x)` for the key types a distribution can carry. */
export function pyInt(x: unknown): number {
  if (typeof x === "boolean") return x ? 1 : 0;
  if (typeof x === "number" && Number.isFinite(x)) return Math.trunc(x);
  if (typeof x === "string" && /^\s*[+-]?\d+(_\d+)*\s*$/.test(x)) {
    return Number.parseInt(x.replaceAll("_", "").trim(), 10);
  }
  throw new TypeError(`invalid literal for int(): ${pyRepr(x)}`);
}

function intKeys(qid: string, dist: Dist): Dist {
  try {
    return new Map([...dist].map(([k, v]) => [pyInt(k), v]));
  } catch {
    throw new SystemOneResponseError(`Score levels for '${qid}' are not integers.`);
  }
}

const sortedStr = (keys: Iterable<unknown>): string =>
  pyRepr([...keys].map(pyStr).sort(compareCodePoints));

/** `floats`: every value is a Python float (derived P(true) values), whatever it looks like. */
function normalise(
  qid: string,
  dist: Dist,
  expected: ReadonlySet<unknown>,
  floats = false,
): Map<unknown, number> {
  if (dist.size !== expected.size || [...dist.keys()].some((k) => !expected.has(k))) {
    throw new SystemOneResponseError(
      `The answer for '${qid}' has outcomes ${sortedStr(dist.keys())}, ` +
        `expected ${sortedStr(expected)}.`,
    );
  }
  for (const value of dist.values()) {
    // bool counts as a number, as in Python (bool is an int).
    if (!isNumber(value) || !Number.isFinite(Number(value)) || Number(value) < 0) {
      throw new SystemOneResponseError(`The answer for '${qid}' has an invalid probability.`);
    }
    if (Number(value) > 1 && expected.size === 2) {
      // A binary P above 1 is not an unnormalised score, it is wrong.
      throw new SystemOneResponseError(`The answer for '${qid}' has a probability above 1.`);
    }
  }
  const values = [...dist.values()] as (number | boolean)[];
  const total = pySum(values.map(Number), (_, i) => !floats && !isFloat(values[i]));
  if (total <= 0) throw new SystemOneResponseError(`The answer for '${qid}' is all zeros.`);
  return new Map([...dist].map(([k, v]) => [k, Number(v) / total]));
}

// shortcut: JS cannot tell 1 from 1.0, so integral numbers count as Python ints (what JSON gives).
const isFloat = (v: unknown): boolean => typeof v === "number" && !Number.isInteger(v);

/**
 * Python 3.12+ `sum()` from 0: ints add plainly; once a float is seen, floats are added with
 * Neumaier compensation, which can differ from a naive sum in the last bit.
 */
function pySum(values: number[], isInt: (v: number, i: number) => boolean): number {
  let f = 0;
  let c = 0;
  let floats = false;
  values.forEach((x, i) => {
    if (!floats || isInt(x, i)) {
      f += x;
      floats ||= !isInt(x, i);
      return;
    }
    const t = f + x;
    c += Math.abs(f) >= Math.abs(x) ? f - t + x : x - t + f;
    f = t;
  });
  return c && Number.isFinite(c) ? f + c : f;
}
