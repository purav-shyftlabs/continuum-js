// Ported from tests/unit/agent/trace/test_trace_fork_reflection.py @ continuum 2.1.0 (fa2f7de)
// ReflectionAgent is Forkable: resumeFrom re-runs from the attempt owning the forked step, with the
// override applied to its recovered input and the lineage stamped. Traces and edits are generated.
import { describe, it } from "vitest";
import { BaseAgent, ReflectionConfig } from "../../../src/index.js";
import { ReflectionAgent } from "../../../src/workflow/index.js";
import { resumesAtStage, satisfiesForkable, unknownStepRaises } from "./fork-orchestrator.js";

const makeReflection = () =>
  new ReflectionAgent({
    name: "reflection-agent",
    agent: new BaseAgent({ name: "writer", instructions: "Write concise summaries." }),
    reflectionConfig: new ReflectionConfig({ maxReflections: 3 }),
  });

describe("test_trace_fork_reflection", () => {
  it("test_reflection_satisfies_forkable", () => satisfiesForkable(makeReflection));

  it("test_reflection_resume_from_starts_at_attempt", () =>
    resumesAtStage(makeReflection, (n) => Array(n).fill("writer"), "startAttempt", 4));

  it("test_reflection_resume_from_unknown_step_raises", () =>
    unknownStepRaises(makeReflection, ["writer", "writer"]));
});
