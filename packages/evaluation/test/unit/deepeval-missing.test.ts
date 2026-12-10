// TS-only: without deepeval both evaluators fail with Python's ImportError text, naming npm.
import { describe, expect, it, vi } from "vitest";
import { DeepEvalEvaluator } from "../../src/deepeval.js";
import { RagasEvaluator } from "../../src/ragas.js";
import { EvalCase } from "../../src/types.js";

vi.mock("deepeval", () => {
  throw Object.assign(new Error("Cannot find package 'deepeval'"), {
    code: "ERR_MODULE_NOT_FOUND",
  });
});

const MESSAGE = "deepeval is not installed.\nInstall it with:  npm install deepeval";

describe("missing deepeval", () => {
  it.each([
    ["DeepEvalEvaluator.create", () => DeepEvalEvaluator.create()],
    ["RagasEvaluator.create", () => RagasEvaluator.create()],
    [
      "DeepEvalEvaluator.evaluate",
      () => new DeepEvalEvaluator().evaluate(new EvalCase({ input_text: "q" }), "a"),
    ],
    [
      "RagasEvaluator.evaluate",
      () => new RagasEvaluator().evaluate(new EvalCase({ input_text: "q" }), "a"),
    ],
  ])("%s throws ImportError", async (_label, call) => {
    await expect(call()).rejects.toMatchObject({ name: "ImportError", message: MESSAGE });
  });
});
