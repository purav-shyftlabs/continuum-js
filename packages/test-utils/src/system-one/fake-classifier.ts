// FakeClassifier from tests/unit/system_one/conftest.py: a System One backend whose answers are
// scripted per question kind. Default answers must match Python exactly (tests compare floats).
import {
  type QuestionKind,
  SystemOneCapabilities,
  SystemOneCapabilityError,
  type SystemOneQuestion,
  SystemOneRawResult,
} from "../pending.js";

export type AnswerFn = (
  qid: string,
  q: SystemOneQuestion,
) => Record<string, unknown> | ReadonlyMap<unknown, unknown>;

export interface FakeClassifierOptions {
  kinds?: Iterable<QuestionKind>;
  structuredState?: boolean;
  egress?: "remote" | "local";
  maxQuestions?: number | null;
  model?: string;
  answer?: AnswerFn;
  rawConfidence?: number | null;
  usage?: Record<string, unknown>;
}

// Python raises ZeroDivisionError for a one-label choice or a zero-level score; so does this.
const div = (a: number, b: number) => {
  if (b === 0) throw new RangeError("float division by zero");
  return a / b;
};

/** binary 0.8/0.2; choice 0.6 for the first label and 0.4/(n-1) each for the rest; score uniform. */
export const defaultAnswer: AnswerFn = (_qid, q) => {
  if (q.kind === "binary") return { true: 0.8, false: 0.2 };
  if (q.kind === "choice") {
    const labels = [...q.labels.keys()];
    const rest = div(0.4, labels.length - 1);
    return Object.fromEntries(labels.map((l, i) => [l, i === 0 ? 0.6 : rest]));
  }
  const levels = q.levels.length;
  const p = div(1.0, levels);
  return Object.fromEntries(Array.from({ length: levels }, (_, i) => [i, p]));
};

export class FakeClassifier {
  readonly name = "fake";
  readonly model: string;
  readonly capabilities: SystemOneCapabilities;
  readonly calls: [state: unknown, questions: Record<string, SystemOneQuestion>][] = [];
  private readonly answer: AnswerFn;
  private readonly rawConfidence: number | null;
  private readonly usage: Record<string, unknown>;

  constructor({
    kinds = ["binary", "choice", "score"],
    structuredState = true,
    egress = "local",
    maxQuestions = null,
    model = "fake-1",
    answer,
    rawConfidence = null,
    usage,
  }: FakeClassifierOptions = {}) {
    this.model = model;
    this.capabilities = new SystemOneCapabilities({
      question_types: kinds,
      max_questions: maxQuestions,
      structured_state: structuredState,
      egress,
      calibrated: false,
    });
    this.answer = answer ?? defaultAnswer;
    this.rawConfidence = rawConfidence;
    this.usage = usage ?? {};
  }

  async classify(
    state: unknown,
    questions: Record<string, SystemOneQuestion>,
  ): Promise<SystemOneRawResult> {
    this.calls.push([state, { ...questions }]);
    for (const [qid, q] of Object.entries(questions)) {
      if (!this.capabilities.question_types.has(q.kind)) {
        throw new SystemOneCapabilityError(`fake backend cannot answer ${q.kind} (${qid})`);
      }
    }
    const entries = Object.entries(questions);
    const ids = entries.map(([id]) => id);
    const rc = this.rawConfidence;
    return new SystemOneRawResult({
      distributions: Object.fromEntries(entries.map(([id, q]) => [id, this.answer(id, q)])),
      raw_confidence: rc === null ? {} : Object.fromEntries(ids.map((id) => [id, rc])),
      model: this.model,
      usage: this.usage,
    });
  }
}
