// FakeClassifier (tests/unit/system_one/conftest.py) lives in @continuum/test-utils, because agent
// package tests use it too (spec 08 §2); System One tests import it from here.
export {
  type AnswerFn,
  defaultAnswer,
  FakeClassifier,
  type FakeClassifierOptions,
} from "@continuum/test-utils";
