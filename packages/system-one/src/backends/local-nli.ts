// Port of continuum/system_one/backends/local_nli.py: local NLI backend, `local:<hf-model-id>`,
// e.g. `local:cross-encoder/nli-deberta-v3-small`.
//
// A natural-language-inference cross-encoder scores (premise, hypothesis) pairs as contradiction /
// entailment / neutral. The state is the premise; each question becomes hypotheses:
//
// - binary: its `true_criteria` when that is a statement, else its instructions. NLI judges
//   statements, not questions, so seams give binary questions a declarative true-criterion.
//   P(true) = entailment / (entailment + contradiction); neutral is dropped.
// - choice: one hypothesis per label (its description, else the label itself); the entailment
//   probabilities are normalised across labels.
// - score: not native. The shared layer asks it as a choice over the levels.
//
// Runs on this machine, so it declares egress `local`: the backend a run tainted with `phi` can
// still use when a remote one is denied. It is text-only; the layer sends JSON state as JSON text.
//
// Needs the optional peer `@huggingface/transformers` (ONNX weights; spec 07 section 4 item 11).
// The model is loaded on first use, once; constructing the backend loads nothing.
import { getLogger, pyJsonDumps, pyRepr, pyStrip } from "@shyftlabs/continuum-core";
import {
  SystemOneBackendError,
  SystemOneCapabilityError,
  SystemOneNotConfiguredError,
} from "../exceptions.js";
import {
  BinaryQuestion,
  ChoiceQuestion,
  type Distribution,
  type Question,
  SystemOneCapabilities,
  type SystemOneClassifier,
  SystemOneRawResult,
} from "../types.js";

const logger = getLogger("continuum.system_one.backends.local_nli");

export const DEFAULT_MODEL = "cross-encoder/nli-deberta-v3-small";

// A variable specifier: the optional peer stays out of the bundle and the type graph.
// webpackIgnore (Turbopack honors it too): a bundler fails the app's build when an optional peer it
// sees is not installed; Node still resolves it at run time.
const TRANSFORMERS: string = "@huggingface/transformers";

// The reported model stays the HF id (trace parity); transformers.js loads an ONNX mirror of it.
const ONNX_ALIASES: Readonly<Record<string, string>> = {
  [DEFAULT_MODEL]: "Xenova/nli-deberta-v3-small",
};

type Id2Label = Record<string | number, unknown> | ReadonlyMap<unknown, unknown>;

/**
 * A cross-encoder as this backend uses it (the shape of sentence-transformers' `CrossEncoder`):
 * `predict` returns one probability row per pair, in the order of `config.id2label`.
 */
export interface CrossEncoderLike {
  predict(pairs: [string, string][]): Promise<number[][]> | number[][];
  config?: { id2label?: Id2Label | null } | null;
  model?: { config?: { id2label?: Id2Label | null } | null } | null;
}

/** Options for {@link LocalNLIClassifier}. */
export interface LocalNLIClassifierOptions {
  model?: string | null;
  /** An already-loaded cross-encoder (tests, custom runtimes); skips loading. */
  crossEncoder?: CrossEncoderLike | null;
  /** transformers.js device, e.g. `"cpu"`, `"webgpu"`. */
  device?: string | null;
}

/** Python `_text`: strings as they are, anything else as `json.dumps(ensure_ascii=False)`. */
export function _text(value: unknown): string {
  return typeof value === "string" ? value : pyJsonDumps(value, { ensureAscii: false });
}

const statement = (v: unknown): v is string => typeof v === "string" && pyStrip(v) !== "";

/** An NLI cross-encoder running in-process as a System One backend. */
export class LocalNLIClassifier implements SystemOneClassifier {
  static {
    Object.defineProperty(LocalNLIClassifier.prototype, Symbol.for("nodejs.util.inspect.custom"), {
      value(this: LocalNLIClassifier) {
        return this.toString();
      },
    });
  }
  readonly name: string = "local";
  readonly capabilities: SystemOneCapabilities = new SystemOneCapabilities({
    question_types: ["binary", "choice"],
    max_questions: null,
    structured_state: false,
    egress: "local",
    calibrated: false,
  });
  readonly model: string;
  readonly #device: string | null;
  #ce: CrossEncoderLike | null;
  #loading: Promise<CrossEncoderLike> | undefined;
  #labelIndex: Record<string, number> | null = null;

  constructor(options: LocalNLIClassifierOptions = {}) {
    this.model = options.model ?? DEFAULT_MODEL;
    this.#device = options.device ?? null;
    this.#ce = options.crossEncoder ?? null;
  }

  toString(): string {
    return `LocalNLIClassifier(model=${pyRepr(this.model)})`;
  }

  /** Load the model through transformers.js. Internal; replaced in tests. */
  async _load(): Promise<CrossEncoderLike> {
    let tf: TransformersModule;
    try {
      tf = (await import(/* webpackIgnore: true */ TRANSFORMERS)) as TransformersModule;
    } catch (e) {
      throw new SystemOneNotConfiguredError(
        "The local System One backend needs @huggingface/transformers: npm install @huggingface/transformers.",
        { configKey: "system_one_backend", originalError: e instanceof Error ? e : null },
      );
    }
    logger.info("Loading local System One NLI model %s", this.model);
    const id = ONNX_ALIASES[this.model] ?? this.model;
    try {
      const [tokenizer, model] = await Promise.all([
        tf.AutoTokenizer.from_pretrained(id),
        tf.AutoModelForSequenceClassification.from_pretrained(
          id,
          this.#device ? { device: this.#device } : {},
        ),
      ]);
      return {
        config: model.config,
        async predict(pairs) {
          const inputs = tokenizer(
            pairs.map((p) => p[0]),
            { text_pair: pairs.map((p) => p[1]), padding: true, truncation: true },
          );
          const { logits } = await model(inputs);
          return logits.tolist().map(softmax);
        },
      };
    } catch (e) {
      throw new SystemOneNotConfiguredError(
        `Could not load the local System One model ${pyRepr(this.model)} ` +
          `(${errName(e)}); transformers.js needs a checkpoint that publishes ONNX weights.`,
        { configKey: "system_one_backend", originalError: e instanceof Error ? e : null },
      );
    }
  }

  // Python's lock becomes a memoised promise: concurrent first calls share one load.
  async #encoder(): Promise<CrossEncoderLike> {
    if (!this.#ce) {
      this.#loading ??= this._load().finally(() => {
        this.#loading = undefined;
      });
      this.#ce = await this.#loading;
    }
    this.#labelIndex ??= _labelIndex(this.#ce, this.model);
    return this.#ce;
  }

  async classify(state: unknown, questions: Record<string, Question>): Promise<SystemOneRawResult> {
    const premise = _text(state);
    const pairs: [string, string][] = [];
    const spans: [string, number, string[]][] = [];
    for (const [qid, question] of Object.entries(questions)) {
      if (question instanceof BinaryQuestion) {
        const hypothesis = statement(question.true_criteria)
          ? question.true_criteria
          : _text(question.instructions);
        spans.push([qid, pairs.length, ["true"]]);
        pairs.push([premise, hypothesis]);
      } else if (question instanceof ChoiceQuestion) {
        const labels = [...question.labels.keys()];
        spans.push([qid, pairs.length, labels]);
        for (const label of labels) {
          const description = question.labels.get(label);
          pairs.push([premise, statement(description) ? description : label]);
        }
      } else {
        throw new SystemOneCapabilityError(
          `The local NLI backend cannot answer a ${question.kind} question ('${qid}').`,
        );
      }
    }

    const probs = await this.#predict(pairs);
    const { entailment: ent, contradiction: con } = this.#labelIndex as Record<string, number>;
    const at = (row: number, col: number): number => Number(probs[row]?.[col]);

    const distributions: Record<string, Distribution> = {};
    for (const [qid, start, outcomes] of spans) {
      if (questions[qid] instanceof BinaryQuestion) {
        const e = at(start, ent as number);
        const total = e + at(start, con as number);
        const p = total > 0 ? e / total : 0.5;
        distributions[qid] = { true: p, false: 1.0 - p };
      } else {
        const scores = outcomes.map((label, i) => [label, at(start + i, ent as number)] as const);
        const total = scores.reduce((sum, [, s]) => sum + s, 0);
        distributions[qid] = new Map(
          scores.map(([label, s]) => [label, total > 0 ? s / total : 1.0 / scores.length]),
        );
      }
    }
    return new SystemOneRawResult({ distributions, model: this.model });
  }

  async #predict(pairs: [string, string][]): Promise<number[][]> {
    const encoder = await this.#encoder();
    try {
      return await encoder.predict(pairs);
    } catch (e) {
      throw new SystemOneBackendError(`The local NLI model failed (${errName(e)}).`, {
        backend: this.name,
        originalError: e instanceof Error ? e : null,
      });
    }
  }
}

/**
 * Where 'entailment' and 'contradiction' sit in this model's output, read from the model's own
 * config: models disagree on the order, and a hard-coded index would read contradiction as
 * agreement on some of them.
 */
export function _labelIndex(encoder: CrossEncoderLike, model: string): Record<string, number> {
  let id2label: Id2Label | null | undefined;
  for (const owner of [encoder, encoder.model]) {
    id2label = owner?.config?.id2label;
    if (id2label && (id2label instanceof Map ? id2label.size : Object.keys(id2label).length)) break;
  }
  const items = id2label instanceof Map ? [...id2label] : Object.entries(id2label ?? {});
  const index: Record<string, number> = {};
  for (const [i, name] of items) index[String(name).toLowerCase()] = Number(i);
  if (!("entailment" in index) || !("contradiction" in index)) {
    throw new SystemOneNotConfiguredError(
      `Model ${pyRepr(model)} does not label its outputs 'entailment'/'contradiction'; ` +
        "the local System One backend needs an NLI cross-encoder.",
      { configKey: "system_one_backend" },
    );
  }
  return index;
}

function softmax(row: number[]): number[] {
  const max = Math.max(...row);
  const exps = row.map((x) => Math.exp(x - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((x) => x / sum);
}

const errName = (e: unknown): string =>
  (e as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof e;

/** The slice of `@huggingface/transformers` this backend calls. */
interface TransformersModule {
  AutoTokenizer: {
    from_pretrained(
      id: string,
    ): Promise<
      (
        text: string[],
        options: { text_pair: string[]; padding: boolean; truncation: boolean },
      ) => unknown
    >;
  };
  AutoModelForSequenceClassification: {
    from_pretrained(
      id: string,
      options: { device?: string },
    ): Promise<
      ((inputs: unknown) => Promise<{ logits: { tolist(): number[][] } }>) & {
        config: { id2label?: Id2Label | null };
      }
    >;
  };
}
