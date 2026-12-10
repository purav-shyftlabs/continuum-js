// Ported from tests/unit/agent/trace/test_trace_fork_loop.py @ continuum 2.1.0 (fa2f7de)
// LoopAgent is Forkable: resumeFrom re-runs from the iteration owning the forked step, with the
// override applied to its recovered input and the lineage stamped. Traces and edits are generated.
import { describe, it } from "vitest";
import { BaseAgent, TerminationConfig, TerminationType } from "../../../src/index.js";
import { LoopAgent } from "../../../src/workflow/index.js";
import { resumesAtStage, satisfiesForkable, unknownStepRaises } from "./fork-orchestrator.js";

const makeLoop = () =>
  new LoopAgent({
    name: "refiner-loop",
    agent: new BaseAgent({ name: "refiner", instructions: "Improve the text." }),
    termination: new TerminationConfig({
      type: TerminationType.OUTPUT_MATCH,
      pattern: "STOP",
      maxIterations: 5,
    }),
  });

describe("test_trace_fork_loop", () => {
  it("test_loop_satisfies_forkable", () => satisfiesForkable(makeLoop));

  it("test_loop_resume_from_starts_at_iteration", () =>
    resumesAtStage(makeLoop, (n) => Array(n).fill("refiner"), "startIteration", 5));

  it("test_loop_resume_from_unknown_step_raises", () =>
    unknownStepRaises(makeLoop, ["refiner", "refiner"]));
});
