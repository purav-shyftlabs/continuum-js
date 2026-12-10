// Ported from tests/unit/agent/trace/test_trace_fork_supervised.py @ continuum 2.1.0 (fa2f7de)
// SupervisedSequentialAgent is Forkable: resumeFrom re-runs from the pipeline stage owning the forked
// step, with the override applied to its recovered input and the lineage stamped. Traces and edits
// are generated.
import { describe, it } from "vitest";
import { BaseAgent } from "../../../src/index.js";
import { SupervisedSequentialAgent } from "../../../src/workflow/index.js";
import { resumesAtStage, satisfiesForkable, unknownStepRaises } from "./fork-orchestrator.js";

const LABELS = ["researcher", "analyst", "writer"];
const makeSupervised = () =>
  new SupervisedSequentialAgent({
    name: "supervised-pipeline",
    agents: [
      new BaseAgent({ name: "researcher", instructions: "Research the topic." }),
      new BaseAgent({ name: "analyst", instructions: "Analyze the findings." }),
      new BaseAgent({ name: "writer", instructions: "Write the summary." }),
    ],
  });

describe("test_trace_fork_supervised", () => {
  it("test_supervised_satisfies_forkable", () => satisfiesForkable(makeSupervised));

  it("test_supervised_resume_from_starts_at_stage", () =>
    resumesAtStage(makeSupervised, (n) => LABELS.slice(0, n), "startStage", 3));

  it("test_supervised_resume_from_unknown_step_raises", () =>
    unknownStepRaises(makeSupervised, LABELS.slice(0, 2)));
});
