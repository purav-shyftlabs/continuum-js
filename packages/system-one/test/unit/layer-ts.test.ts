// TS-only: edge cases of the layer and registry that have no Python test of their own.
import { type IContainer, setContainerLocator, settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  BinaryQuestion,
  ChoiceQuestion,
  classify,
  requireBackend,
  SystemOneNotConfiguredError,
} from "../../src/index.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import { FakeClassifier } from "../helpers/fake-classifier.js";

useCleanSystemOneState();

const labelsArb = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 2, maxLength: 6 });

describe("the planned wire is a dict", () => {
  it("a derived sub-question key equal to an asked ID is sent once, in its first position", async () => {
    await fc.assert(
      fc.asyncProperty(
        labelsArb,
        fc.nat(),
        fc.integer({ min: 0, max: 4 }),
        async (labels, k, max) => {
          const clash = `a::${labels[k % labels.length]}`;
          const backend = new FakeClassifier({
            kinds: ["binary"],
            maxQuestions: max,
            answer: () => ({ true: 0.5, false: 0.5 }),
          });
          const questions = {
            a: new ChoiceQuestion({
              instructions: "Which?",
              labels: new Map(labels.map((l) => [l, null])),
            }),
            [clash]: new BinaryQuestion({ instructions: "Explicit?" }),
          };
          await classify("s", questions, { classifier: backend });
          const sent = backend.calls.flatMap(([, qs]) => Object.entries(qs));
          expect(sent.map(([id]) => id)).toEqual(labels.map((l) => `a::${l}`));
          // Python's dict.update: the later (explicit) question overwrites the derived one.
          expect(Object.fromEntries(sent)[clash]).toBe(questions[clash]);
          expect(backend.calls).toHaveLength(max ? Math.ceil(labels.length / max) : 1);
        },
      ),
    );
  });
});

describe("requireBackend with a container that predates hasSystemOneClassifier", () => {
  afterEach(() => setContainerLocator(null));

  it("falls back to reading systemOneClassifier", () => {
    fc.assert(
      fc.property(fc.boolean(), (has) => {
        settings.systemOneBackend = "";
        const c = { systemOneClassifier: has ? new FakeClassifier() : null };
        setContainerLocator(() => c as unknown as IContainer);
        const check = () => requireBackend(null, { seam: "router" });
        if (has) expect(check).not.toThrow();
        else expect(check).toThrow(SystemOneNotConfiguredError);
      }),
    );
  });
});
