// Ported from tests/unit/system_one/test_contract_suite.py @ continuum 2.1.0 (fa2f7de)
// The contract suite passes a correct fake and catches a broken one. Python swaps a suite method
// and calls it; here the broken-backend tests call the exported check functions directly.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Question,
  type QuestionKind,
  type State,
  SystemOneBackendError,
  SystemOneRawResult,
} from "../../src/index.js";
import {
  checkAnswerKeysMatchQuestionIds,
  checkFailuresMapToContinuumExceptions,
  checkMeetsItsLatencyBudget,
  checkUndeclaredKindsAreRefused,
  defineSystemOneContract,
} from "../../src/testing.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import { FakeClassifier } from "../helpers/fake-classifier.js";

useCleanSystemOneState();

const RUNS = { numRuns: 15 };
const KINDS: QuestionKind[] = ["binary", "choice", "score"];
const assertionError = { name: "AssertionError" };

class Erroring extends FakeClassifier {
  override async classify(): Promise<SystemOneRawResult> {
    throw new SystemOneBackendError("backend unavailable", { backend: this.name });
  }
}

describe("TestFakeBackendMeetsTheContract", () => {
  defineSystemOneContract({
    makeClassifier: () => new FakeClassifier(),
    makeFailingClassifier: () => new Erroring(),
  });
});

describe("TestTheSuiteCatchesABrokenBackend", () => {
  it("test_a_backend_that_drops_answers_fails", async () => {
    await fc.assert(
      fc.asyncProperty(fc.subarray(KINDS, { minLength: 1 }), fc.nat(), async (kinds, seed) => {
        class Dropping extends FakeClassifier {
          override async classify(state: State, questions: Record<string, Question>) {
            const raw = await super.classify(state, questions);
            const ids = Object.keys(raw.distributions);
            // Drop at least one answer, chosen from the seed.
            for (const [i, id] of ids.entries()) {
              if (i === seed % ids.length || (seed >> (i + 4)) & 1) delete raw.distributions[id];
            }
            return raw;
          }
        }
        await expect(
          checkAnswerKeysMatchQuestionIds(new Dropping({ kinds })),
        ).rejects.toMatchObject(assertionError);
      }),
      RUNS,
    );
  });

  it("test_a_backend_that_leaks_raw_exceptions_fails", async () => {
    const raw = fc.constantFrom(
      () => new Error("socket closed"),
      () => new TypeError("fetch failed"),
      () => new RangeError("bad"),
      () => "a string",
    );
    await fc.assert(
      fc.asyncProperty(raw, async (make) => {
        class Leaking extends FakeClassifier {
          override async classify(): Promise<SystemOneRawResult> {
            throw make();
          }
        }
        await expect(checkFailuresMapToContinuumExceptions(new Leaking())).rejects.toMatchObject({
          ...assertionError,
          message: expect.stringMatching(/^backend raised \w+, not a SystemOneError subclass$/),
        });
      }),
      RUNS,
    );
  });

  it("test_a_backend_over_its_latency_budget_fails", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 10 }), async (budget) => {
        class Slow extends FakeClassifier {
          override async classify(state: State, questions: Record<string, Question>) {
            await new Promise((r) => setTimeout(r, budget + 15));
            return super.classify(state, questions);
          }
        }
        await expect(
          checkMeetsItsLatencyBudget(new Slow(), { latencyBudgetMs: budget, latencyRuns: 2 }),
        ).rejects.toMatchObject({
          ...assertionError,
          message: expect.stringMatching(/^p95 \d+\.\d ms exceeds the \d+\.\d ms budget$/),
        });
      }),
      { numRuns: 4 },
    );
  });

  it("test_a_backend_that_answers_an_undeclared_kind_fails", async () => {
    // Declaring some kinds but answering others anyway means capabilities lie, and the shared
    // layer's gap-filling decisions are made on a lie.
    await fc.assert(
      fc.asyncProperty(fc.subarray(KINDS, { minLength: 1, maxLength: 2 }), async (kinds) => {
        class Overclaiming extends FakeClassifier {
          override async classify(_state: State, questions: Record<string, Question>) {
            return new SystemOneRawResult({
              distributions: Object.fromEntries(
                Object.keys(questions).map((qid) => [qid, { a: 0.5, b: 0.5 }]),
              ),
              model: this.model,
            });
          }
        }
        await expect(
          checkUndeclaredKindsAreRefused(new Overclaiming({ kinds })),
        ).rejects.toMatchObject({
          ...assertionError,
          message: expect.stringMatching(/^backend declares \[.*\] but answered a \w+ question$/),
        });
      }),
      RUNS,
    );
  });
});
