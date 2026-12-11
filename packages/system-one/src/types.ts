// Port of continuum/system_one/types.py: question, answer, capability and provenance types.
// Frozen dataclasses become classes with readonly snake_case fields frozen at the end of the
// constructor; ClassVar `kind` is both a static and an instance getter (the layer reads `q.kind`).
import { type ISystemOneClassifier, pyReprStr, pyStrip } from "@shyftlabs/continuum-core";

export type QuestionKind = "binary" | "choice" | "score";

/** What a question may say, and what state may be: text or JSON-shaped data. */
export type QuestionContent = string | Record<string, unknown> | unknown[];
export type State = string | Record<string, unknown> | unknown[];

/** Python's ValueError; a RangeError so `instanceof RangeError` holds too. */
// shortcut: lives here until core compat exports a shared ValueError; move it there then.
export class ValueError extends RangeError {
  static {
    ValueError.prototype.name = "ValueError";
  }
}

/** Python truthiness for the JSON-shaped values instructions may be. */
function pyFalsy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (v instanceof Map || v instanceof Set) return v.size === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

function requireInstructions(instructions: unknown): void {
  const empty =
    typeof instructions === "string" ? pyStrip(instructions) === "" : pyFalsy(instructions);
  if (empty) throw new ValueError("A System One question needs non-empty instructions.");
}

/**
 * A yes/no judgement. The answer is the probability that it is true. `true_criteria` /
 * `false_criteria` optionally say what should count as each outcome.
 */
export class BinaryQuestion {
  static readonly kind: QuestionKind = "binary";
  readonly instructions: QuestionContent;
  readonly true_criteria: unknown;
  readonly false_criteria: unknown;

  constructor(init: {
    instructions: QuestionContent;
    true_criteria?: unknown;
    false_criteria?: unknown;
  }) {
    this.instructions = init.instructions;
    this.true_criteria = init.true_criteria ?? null;
    this.false_criteria = init.false_criteria ?? null;
    requireInstructions(this.instructions);
    Object.freeze(this);
  }

  get kind(): "binary" {
    return "binary";
  }
}

/** Labels as a Map, a record, or entries. A Map keeps integer-like labels in insertion order. */
export type Labels =
  | ReadonlyMap<string, unknown>
  | Record<string, unknown>
  | Iterable<readonly [string, unknown]>;

/**
 * Pick one label from a fixed set. `labels` maps each label to an optional description of when it
 * applies. Include a `none` label when the set may not cover every input.
 */
export class ChoiceQuestion {
  static readonly kind: QuestionKind = "choice";
  readonly instructions: QuestionContent;
  /** Copied, so a caller editing its labels after asking cannot change a question in flight. */
  readonly labels: ReadonlyMap<string, unknown>;

  constructor(init: { instructions: QuestionContent; labels: Labels }) {
    this.instructions = init.instructions;
    requireInstructions(this.instructions);
    const l = init.labels;
    const labels = new Map(
      Symbol.iterator in l ? (l as Iterable<readonly [string, unknown]>) : Object.entries(l),
    );
    if (labels.size < 2) throw new ValueError("A ChoiceQuestion needs at least two labels.");
    this.labels = labels;
    Object.freeze(this);
  }

  get kind(): "choice" {
    return "choice";
  }

  /** `labels.items()` in insertion order. */
  labelEntries(): [string, unknown][] {
    return [...this.labels];
  }
}

/**
 * Place the state on an ordered scale. `levels` are described in order and numbered from zero;
 * the answer's `expected` value may fall between levels.
 */
export class ScoreQuestion {
  static readonly kind: QuestionKind = "score";
  readonly instructions: QuestionContent;
  readonly levels: readonly unknown[];

  constructor(init: { instructions: QuestionContent; levels: Iterable<unknown> }) {
    this.instructions = init.instructions;
    requireInstructions(this.instructions);
    const levels = Object.freeze([...init.levels]);
    if (levels.length < 2) throw new ValueError("A ScoreQuestion needs at least two levels.");
    this.levels = levels;
    Object.freeze(this);
  }

  get kind(): "score" {
    return "score";
  }
}

export type Question = BinaryQuestion | ChoiceQuestion | ScoreQuestion;

/**
 * What a backend can do, declared so the shared layer can plan around it. `egress` is exposed to
 * the policy check (`remote`: the state leaves the process). `calibrated` is the backend's claim.
 */
export class SystemOneCapabilities {
  readonly question_types: ReadonlySet<QuestionKind>;
  readonly max_questions: number | null;
  readonly structured_state: boolean;
  readonly egress: "remote" | "local";
  readonly calibrated: boolean;

  constructor(init: {
    question_types: Iterable<QuestionKind>;
    max_questions?: number | null;
    structured_state?: boolean;
    egress?: "remote" | "local";
    calibrated?: boolean;
  }) {
    this.question_types = new Set(init.question_types);
    this.max_questions = init.max_questions ?? null;
    this.structured_state = init.structured_state ?? true;
    this.egress = init.egress ?? "remote";
    this.calibrated = init.calibrated ?? false;
    Object.freeze(this);
  }
}

/** One raw distribution: outcome -> weight. A Map keeps non-string or integer-like keys in order. */
export type Distribution = Record<string, unknown> | ReadonlyMap<unknown, unknown>;

/**
 * A backend's answer, before the shared layer checks it (mutable, as the Python dataclass).
 * `distributions` maps each question ID to its outcomes; `raw_confidence` is the backend's own.
 */
export class SystemOneRawResult {
  distributions: Record<string, Distribution>;
  raw_confidence: Record<string, number>;
  model: string;
  usage: Record<string, unknown>;

  constructor(init: {
    distributions: Record<string, Distribution>;
    raw_confidence?: Record<string, number>;
    model?: string;
    usage?: Record<string, unknown>;
  }) {
    this.distributions = init.distributions;
    this.raw_confidence = init.raw_confidence ?? {};
    this.model = init.model ?? "";
    this.usage = init.usage ?? {};
  }
}

export class BinaryAnswer {
  static readonly kind: QuestionKind = "binary";
  readonly probability: number;
  /** The backend's own; null if it reports none. */
  readonly confidence: number | null;
  readonly filled_in: boolean;

  constructor(init: { probability: number; confidence?: number | null; filled_in?: boolean }) {
    this.probability = init.probability;
    this.confidence = init.confidence ?? null;
    this.filled_in = init.filled_in ?? false;
    Object.freeze(this);
  }

  get kind(): "binary" {
    return "binary";
  }

  get probabilities(): { true: number; false: number } {
    return { true: this.probability, false: 1.0 - this.probability };
  }
}

export class ChoiceAnswer {
  static readonly kind: QuestionKind = "choice";
  readonly label: string;
  // shortcut: a record iterates integer-like labels numerically; switch to a Map if a seam needs
  // label order (the winning `label` is already picked in insertion order).
  readonly probabilities: Record<string, number>;
  readonly confidence: number | null;
  readonly filled_in: boolean;

  constructor(init: {
    label: string;
    probabilities: Record<string, number>;
    confidence?: number | null;
    filled_in?: boolean;
  }) {
    this.label = init.label;
    this.probabilities = init.probabilities;
    this.confidence = init.confidence ?? null;
    this.filled_in = init.filled_in ?? false;
    Object.freeze(this);
  }

  get kind(): "choice" {
    return "choice";
  }
}

export class ScoreAnswer {
  static readonly kind: QuestionKind = "score";
  readonly expected: number;
  readonly probabilities: Record<number, number>;
  readonly confidence: number | null;
  readonly filled_in: boolean;

  constructor(init: {
    expected: number;
    probabilities: Record<number, number>;
    confidence?: number | null;
    filled_in?: boolean;
  }) {
    this.expected = init.expected;
    this.probabilities = init.probabilities;
    this.confidence = init.confidence ?? null;
    this.filled_in = init.filled_in ?? false;
    Object.freeze(this);
  }

  get kind(): "score" {
    return "score";
  }
}

export type Answer = BinaryAnswer | ChoiceAnswer | ScoreAnswer;

/** Who answered, so a trace can say which backend made a decision. */
export class Provenance {
  readonly backend: string;
  readonly model: string;
  readonly latency_ms: number;
  readonly usage: Record<string, unknown>;

  constructor(init: {
    backend: string;
    model: string;
    latency_ms: number;
    usage?: Record<string, unknown>;
  }) {
    this.backend = init.backend;
    this.model = init.model;
    this.latency_ms = init.latency_ms;
    this.usage = init.usage ?? {};
    Object.freeze(this);
  }
}

type AnswerClass<A extends Answer> = (new (init: never) => A) & { readonly kind: QuestionKind };

export class SystemOneResponse {
  readonly answers: Record<string, Answer>;
  readonly provenance: Provenance;

  constructor(init: { answers: Record<string, Answer>; provenance: Provenance }) {
    this.answers = init.answers;
    this.provenance = init.provenance;
    Object.freeze(this);
  }

  // Typed accessors, so a seam reads `resp.choice("route").label` without narrowing the union.

  binary(qid: string): BinaryAnswer {
    return this.typed(qid, BinaryAnswer);
  }

  choice(qid: string): ChoiceAnswer {
    return this.typed(qid, ChoiceAnswer);
  }

  score(qid: string): ScoreAnswer {
    return this.typed(qid, ScoreAnswer);
  }

  private typed<A extends Answer>(qid: string, cls: AnswerClass<A>): A {
    if (!Object.hasOwn(this.answers, qid)) {
      throw Object.assign(new Error(pyReprStr(qid)), { name: "KeyError" });
    }
    const answer = this.answers[qid] as Answer;
    if (!(answer instanceof cls)) {
      throw new TypeError(`Answer '${qid}' is a ${answer.kind} answer, not ${cls.kind}.`);
    }
    return answer;
  }
}

/** {@link ISystemOneClassifier} with this package's types filled in. */
export interface SystemOneClassifier extends ISystemOneClassifier {
  readonly name: string;
  readonly model: string;
  readonly capabilities: SystemOneCapabilities;
  classify(state: State, questions: Record<string, Question>): Promise<SystemOneRawResult>;
}
