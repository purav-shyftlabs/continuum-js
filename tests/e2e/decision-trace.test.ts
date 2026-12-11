// Ported from tests/e2e/test_decision_trace.py @ continuum 2.1.0 (fa2f7de)
//
// Decision trace end to end: a real run attaches the trace to the response and persists it to the
// real Redis trace store by run id. Live LLM and Redis from settings, as in Python; skips without an
// LLM key (`skip_if_no_api_key`) or on a credential error (`@skip_on_api_error`).
import "@shyftlabs/continuum-runtime"; // the global container
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-llm-anthropic/register";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  BaseAgent,
  createRunContext,
} from "@shyftlabs/continuum-agent";
import { hasLlmKey, overrideSettings, skipOnApiError } from "@shyftlabs/continuum-test-utils";
import { getTraceStore } from "@shyftlabs/continuum-trace";
import { describe, expect, it, onTestFinished, type TestContext } from "vitest";

const live = (skip: TestContext["skip"], fn: () => Promise<void>) => {
  if (!hasLlmKey()) skip("No LLM API key configured");
  return skipOnApiError(fn)({ skip } as unknown as TestContext);
};

/** The trace_enabled fixture: the feature on against the real Redis backend. */
function traceEnabled(): void {
  overrideSettings({
    decisionTraceEnabled: true,
    decisionTraceDetail: "full",
    decisionTraceStore: "redis",
  });
  getTraceStore.cacheClear();
  onTestFinished(() => getTraceStore.cacheClear());
}

describe("TestDecisionTraceE2E", () => {
  it("test_trace_attached_and_persisted", ({ skip }) =>
    live(skip, async () => {
      traceEnabled();
      const agent = new BaseAgent({
        name: "trace-e2e-agent",
        instructions: "You are a helpful assistant. Be extremely concise.",
        memoryConfig: new AgentMemoryConfig({ searchMemories: false, storeMemories: false }),
        config: new AgentConfig({ logToSession: false }),
      });
      const runner = new AgentRunner();
      const response = await runner.run(agent, "What is 2+2? Reply with just the number.", {
        context: createRunContext({ runId: "e2e-trace-run" }),
      });

      // attached to the response metadata
      const trace = response.decisionTrace as Record<string, unknown>;
      expect(trace).not.toBeNull();
      expect(trace.run_id).toBe("e2e-trace-run");
      expect(trace.final_response).toBe(response.content);
      const steps = trace.steps as { kind: string }[];
      expect(steps.map((s) => s.kind)).toContain("llm_call");
      const metrics = trace.metrics as { total_tokens: number };
      expect(metrics.total_tokens).toBeGreaterThan(0);

      // persisted to real Redis and readable back by run id
      const store = getTraceStore();
      const persisted = await store.get("e2e-trace-run");
      expect(persisted).not.toBeNull();
      expect(persisted?.finalResponse).toBe(response.content);
      expect(persisted?.metrics().total_tokens).toBe(metrics.total_tokens);
      await store.delete("e2e-trace-run");
    }));
});
