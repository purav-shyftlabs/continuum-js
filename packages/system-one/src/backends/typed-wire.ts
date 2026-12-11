// Port of continuum/system_one/backends/typed_wire.py: the typed-decision wire format shared by Jev
// and Laya. Three question types (noul / choice / score) and answers carrying `noul`,
// `probabilities` and `confidence`; one translation serves every backend that speaks the format.
//
//   BinaryQuestion  <->  noul    {"true": p, "false": 1-p}   <-  {"noul": p}
//   ChoiceQuestion  <->  choice  labels -> probabilities      <-  {"probabilities", "confidence"}
//   ScoreQuestion   <->  score   levels -> probabilities      <-  {"probabilities": {"0": p}}
import { isPlainObject, pyStr, pyStrip } from "@shyftlabs/continuum-core";
import { SystemOneCapabilityError, SystemOneResponseError } from "../exceptions.js";
import { pyInt } from "../layer.js";
import {
  BinaryQuestion,
  ChoiceQuestion,
  type Distribution,
  type Question,
  type QuestionContent,
  ScoreQuestion,
  SystemOneRawResult,
} from "../types.js";

/** Continuum question kind -> wire `type`. */
export const WIRE_TYPE: Readonly<Record<string, string>> = Object.freeze({
  binary: "noul",
  choice: "choice",
  score: "score",
});

/** One question on the wire. Choice criteria stay a Map so integer-like labels keep their order. */
export interface WireQuestion {
  type: string;
  instructions: QuestionContent;
  criteria?: { true: unknown; false: unknown } | ReadonlyMap<string, unknown> | readonly unknown[];
}

const DIGITS = String.raw`\d(?:_?\d)*`;
const FLOAT_RE = new RegExp(
  `^[+-]?(?:(?:${DIGITS}(?:\\.(?:${DIGITS})?)?|\\.${DIGITS})(?:[eE][+-]?${DIGITS})?|inf|infinity|nan)$`,
  "i",
);

/**
 * Python `float(x)` for JSON values: numbers, booleans (1 and 0) and numeric strings (surrounding
 * whitespace, `_` between digits, `inf`, `nan`). Anything else throws.
 */
export function pyFloat(x: unknown): number {
  if (typeof x === "number") return x;
  if (typeof x === "boolean") return x ? 1 : 0;
  if (typeof x === "string") {
    const s = pyStrip(x);
    if (FLOAT_RE.test(s)) {
      const t = s
        .toLowerCase()
        .replaceAll("_", "")
        .replace(/^([+-]?)inf(inity)?$/, "$1Infinity");
      return /nan$/.test(t) ? Number.NaN : Number(t);
    }
  }
  throw new TypeError("could not convert to float");
}

/**
 * Translate one Continuum question into the typed-decision wire format. Criteria are sent only
 * when given: a binary question without them simply has no `criteria` key.
 */
export function toWire(qid: string, question: Question, options: { vendor: string }): WireQuestion {
  if (!Object.hasOwn(WIRE_TYPE, question.kind)) {
    throw new SystemOneCapabilityError(
      `${options.vendor} cannot answer a ${question.kind} question ('${qid}').`,
    );
  }
  const wire: WireQuestion = {
    type: WIRE_TYPE[question.kind] as string,
    instructions: question.instructions,
  };
  if (question instanceof BinaryQuestion) {
    if (question.true_criteria != null || question.false_criteria != null) {
      wire.criteria = { true: question.true_criteria, false: question.false_criteria };
    }
  } else if (question instanceof ChoiceQuestion) {
    wire.criteria = new Map(question.labels);
  } else if (question instanceof ScoreQuestion) {
    wire.criteria = [...question.levels];
  }
  return wire;
}

/** Python truthiness of a JSON value. */
const truthy = (v: unknown): boolean =>
  !(
    v == null ||
    v === false ||
    v === 0 ||
    v === "" ||
    (Array.isArray(v) && v.length === 0) ||
    (isPlainObject(v) && Object.keys(v).length === 0)
  );

/** `dict.items()`; anything that is not a dict throws (Python's AttributeError). */
function items(v: unknown): [string, unknown][] {
  if (!isPlainObject(v)) throw new TypeError("not a dict");
  return Object.entries(v);
}

/**
 * Turn a typed-decision response body into raw distributions. Every asked question must come back
 * with an answer of the right type; anything else is a {@link SystemOneResponseError}, never a guess.
 */
export function parseAnswers(
  body: unknown,
  questions: Record<string, Question>,
  model: string,
  options: { vendor: string },
): SystemOneRawResult {
  const { vendor } = options;
  if (!isPlainObject(body) || !isPlainObject(body.answers)) {
    throw new SystemOneResponseError(`${vendor}'s response has no answers object.`);
  }
  const answers = body.answers;
  const distributions: Record<string, Distribution> = {};
  const rawConfidence: Record<string, number> = {};
  for (const [qid, question] of Object.entries(questions)) {
    const answer = Object.hasOwn(answers, qid) ? answers[qid] : undefined;
    const expected = WIRE_TYPE[question.kind];
    if (!isPlainObject(answer) || answer.type !== expected) {
      throw new SystemOneResponseError(`${vendor} returned no ${expected} answer for '${qid}'.`);
    }
    try {
      if (question instanceof BinaryQuestion) {
        const p = pyFloat(answer.noul);
        distributions[qid] = { true: p, false: 1.0 - p };
      } else if (question instanceof ChoiceQuestion) {
        // shortcut: JSON.parse orders integer-like labels numerically, which only changes which
        // label wins an exact tie; an order-keeping JSON parser would fix it if a backend needs it.
        distributions[qid] = Object.fromEntries(
          items(answer.probabilities).map(([k, v]) => [k, pyFloat(v)]),
        );
      } else {
        distributions[qid] = new Map(
          items(answer.probabilities).map(([k, v]) => [pyInt(k), pyFloat(v)]),
        );
      }
    } catch {
      throw new SystemOneResponseError(`${vendor}'s answer for '${qid}' is malformed.`);
    }
    const conf = typeof answer.confidence === "boolean" ? +answer.confidence : answer.confidence;
    if (typeof conf === "number" && Number.isFinite(conf)) rawConfidence[qid] = conf;
  }
  const usage = isPlainObject(body.usage) ? body.usage : {};
  return new SystemOneRawResult({
    distributions,
    raw_confidence: rawConfidence,
    model: pyStr(truthy(body.model) ? body.model : model),
    usage: Object.fromEntries(Object.entries(usage).filter(([, v]) => v !== null)),
  });
}
