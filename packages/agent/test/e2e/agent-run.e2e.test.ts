// Ported from tests/e2e/test_agent_run.py @ continuum 2.1.0 (fa2f7de)
//
// Full agent execution with a real LLM: response, instructions, usage, clones and an LLM judge.
// Skipped without an LLM key (`skip_if_no_api_key`) or on a credential error (`@skip_on_api_error`).
import { EvalCase, EvaluatorAgent } from "@shyftlabs/continuum-evaluation";
import { describe, expect, it } from "vitest";
import { AgentConfig, AgentRunner, BaseAgent, createRunContext } from "../../src/index.js";
import { live, noMemory } from "./live.js";

const agent = (name: string, instructions: string) =>
  new BaseAgent({
    name,
    instructions,
    memoryConfig: noMemory(),
    config: new AgentConfig({ logToSession: false }),
  });
const ctx = (runId: string) => ({ context: createRunContext({ runId }) });

describe("TestFullAgentRun", () => {
  it(
    "test_simple_agent_returns_response",
    live(async () => {
      const a = agent("test-simple-agent", "You are a helpful assistant. Be extremely concise.");
      const response = await new AgentRunner().run(
        a,
        "What is 2+2? Reply with just the number.",
        ctx("e2e-simple-run"),
      );
      expect(response.content).toContain("4");
      expect(["success", "completed"]).toContain(response.status);
    }),
  );

  it(
    "test_agent_with_system_instructions",
    live(async () => {
      const a = agent(
        "test-pirate-agent",
        "You are a pirate. Always respond in pirate speak. Keep responses under 20 words.",
      );
      const response = await new AgentRunner().run(a, "Hello, how are you?", ctx("e2e-pirate-run"));
      expect(response.content.length).toBeGreaterThan(0);
    }),
  );

  it(
    "test_agent_run_tracks_usage",
    live(async () => {
      const a = agent("test-usage-agent", "Be concise.");
      const response = await new AgentRunner().run(a, "Say hi", ctx("e2e-usage-run"));
      expect(response.usage.totalTokens).toBeGreaterThan(0);
    }),
  );

  it(
    "test_agent_clone_runs_independently",
    live(async () => {
      const original = agent("original-agent", "You always respond with 'ORIGINAL'.");
      const cloned = original.clone({
        name: "cloned-agent",
        instructions: "You always respond with 'CLONED'.",
      });
      const runner = new AgentRunner();
      const a = await runner.run(original, "Identify yourself", ctx("e2e-orig"));
      const b = await runner.run(cloned, "Identify yourself", ctx("e2e-clone"));
      expect(a.agentName).toBe("original-agent");
      expect(b.agentName).toBe("cloned-agent");
      expect(a.content).toBeTruthy();
      expect(b.content).toBeTruthy();
    }),
  );
});

describe("TestEvaluatorE2E", () => {
  const france = () =>
    new EvalCase({ input_text: "What is the capital of France?", expected_output: "Paris" });

  it(
    "test_evaluator_agent_scores_response",
    live(async () => {
      const evaluator = new EvaluatorAgent({
        name: "e2e-judge",
        criteria: ["correctness"],
        passThreshold: 0.5,
      });
      const result = await evaluator.evaluate(france(), "The capital of France is Paris.");
      expect(result.scores).toHaveLength(1);
      expect(result.scores[0]?.criterion).toBe("correctness");
      expect(result.scores[0]?.score).toBeGreaterThan(0);
      expect(result.overall_score).not.toBeNull();
    }),
  );

  it(
    "test_evaluator_detects_wrong_answer",
    live(async () => {
      const evaluator = new EvaluatorAgent({
        name: "e2e-judge-wrong",
        criteria: ["correctness"],
        passThreshold: 0.7,
      });
      const result = await evaluator.evaluate(france(), "The capital of France is Berlin.");
      expect(result.scores[0]?.score).toBeLessThan(0.7);
    }),
  );
});
