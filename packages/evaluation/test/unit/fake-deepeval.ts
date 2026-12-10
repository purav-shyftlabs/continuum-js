// A stand-in for the deepeval module: vi.mock("deepeval", () => import("./fake-deepeval.js")).
// Fake metrics record their options and the test case, and score what the test scripts.

/** What a fake metric's measure() does: set this score/success/reason, or throw. */
export type Outcome = { score?: number | null; success?: boolean; reason?: string | null } | Error;

/** Scripted outcomes by metric class name; unset → score 0.5. */
export const outcomes: Map<string, Outcome> = new Map();
/** Every metric built through the fake module's classes, in order. */
export const created: FakeMetric[] = [];

export class LLMTestCase {
  constructor(readonly params: Record<string, unknown>) {}
}

/** A fake deepeval metric; `name` is the display name, as in deepeval. */
export class FakeMetric {
  name: string | undefined;
  threshold: number | null | undefined;
  score: number | null | undefined;
  success: boolean | undefined;
  reason: string | null | undefined;
  showIndicator = true;
  testCase: unknown;
  measured = false;

  constructor(
    readonly options: Record<string, unknown> = {},
    readonly outcome: Outcome | undefined = undefined,
  ) {
    this.name = options.name as string | undefined;
    this.threshold = options.threshold as number | null | undefined;
  }

  async measure(testCase: unknown): Promise<number | null | undefined> {
    this.testCase = testCase;
    this.measured = true;
    const o = this.outcome ?? outcomes.get(this.constructor.name) ?? { score: 0.5 };
    if (o instanceof Error) throw o;
    Object.assign(this, o);
    return this.score;
  }
}

function metricClass(className: string, displayName: string): typeof FakeMetric {
  const cls = {
    [className]: class extends FakeMetric {
      constructor(options: Record<string, unknown> = {}) {
        super({ ...options, name: displayName });
        created.push(this);
      }
    },
  }[className] as typeof FakeMetric;
  return cls;
}

export const metrics: Record<string, typeof FakeMetric> = {
  FaithfulnessMetric: metricClass("FaithfulnessMetric", "Faithfulness"),
  AnswerRelevancyMetric: metricClass("AnswerRelevancyMetric", "Answer Relevancy"),
  ContextualPrecisionMetric: metricClass("ContextualPrecisionMetric", "Contextual Precision"),
  ContextualRecallMetric: metricClass("ContextualRecallMetric", "Contextual Recall"),
};

/** Forget scripted outcomes and built metrics. */
export function resetFake(): void {
  outcomes.clear();
  created.length = 0;
}
