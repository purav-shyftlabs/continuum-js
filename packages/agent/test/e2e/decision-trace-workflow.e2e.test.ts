// Ported from tests/e2e/test_decision_trace_workflow.py @ continuum 2.1.0 (fa2f7de)
//
// Workflow decision traces with a real LLM and Redis: a SequentialAgent owns one trace spanning its
// sub-agents and resumes from a stage on fork; a RouterAgent records its routing decision and a
// fork with override {route} re-routes.
import { getTraceStore } from "@shyftlabs/continuum-trace";
import { describe, expect, it } from "vitest";
import {
  AgentRunner,
  BaseAgent,
  createRunContext,
  Route,
  RouterAgent,
  RouterConfig,
  SequentialAgent,
} from "../../src/index.js";
import { live, noMemory, noSession, traceCheckpointEnabled } from "./live.js";

const sub = (name: string, instructions: string) =>
  new BaseAgent({ name, instructions, memoryConfig: noMemory(), config: noSession() });

describe("TestWorkflowTraceE2E", () => {
  it(
    "test_sequential_workflow_persists_one_trace",
    live(async () => {
      traceCheckpointEnabled();
      const researcher = sub("researcher", "Give two terse bullet facts about the topic.");
      const writer = sub("writer", "Turn the facts into a one-sentence summary.");
      const pipeline = new SequentialAgent({
        name: "research-pipeline",
        agents: [researcher, writer],
      });
      const runner = new AgentRunner();
      runner.registerAgent(researcher);
      runner.registerAgent(writer);

      const resp = await pipeline.execute(
        "the moon",
        runner,
        createRunContext({ runId: "e2e-wf-seq" }),
      );
      expect(resp.content).toBeTruthy();
      const trace = await getTraceStore().get("e2e-wf-seq");
      expect(trace, "workflow run persisted no trace").not.toBeNull();
      expect(trace?.rootAgent).toBe("research-pipeline");
      const agents = new Set(trace?.steps.map((s) => s.agentName));
      expect(agents).toContain("researcher");
      expect(agents).toContain("writer");

      await getTraceStore().delete("e2e-wf-seq");
    }),
  );

  it(
    "test_sequential_fork_resumes_from_stage",
    live(async () => {
      traceCheckpointEnabled();
      const pipeline = new SequentialAgent({
        name: "rw-pipeline",
        agents: [
          sub("researcher", "List two facts about the topic."),
          sub("writer", "Write one sentence from the facts."),
          sub("editor", "Tighten the sentence to <12 words."),
        ],
      });
      const runner = new AgentRunner();
      await pipeline.execute("volcanoes", runner, createRunContext({ runId: "e2e-wf-seq-fork" }));
      const store = getTraceStore();
      const parent = await store.get("e2e-wf-seq-fork");
      const writerStep = parent?.steps.find((s) => s.agentName === "writer");
      if (!writerStep) throw new Error("no writer step");

      const forked = await runner.fork("e2e-wf-seq-fork", writerStep.stepId, {
        agent: pipeline,
        override: { replace_last_user: "Facts: the sky is green; rivers flow uphill." },
        label: "resume at writer",
      });
      const child = await store.get(forked.runId);
      expect(child?.parentRunId).toBe("e2e-wf-seq-fork");
      const childAgents = new Set(child?.steps.map((s) => s.agentName));
      expect(childAgents).not.toContain("researcher");
      expect(childAgents).toContain("writer");
      expect(childAgents).toContain("editor");

      await store.delete("e2e-wf-seq-fork");
      await store.delete(forked.runId);
    }),
  );

  it(
    "test_router_capture_and_reroute_fork",
    live(async () => {
      traceCheckpointEnabled();
      const billing = sub("billing-agent", "Answer the billing question in one line.");
      const technical = sub("technical-agent", "Answer the technical question in one line.");
      const router = new RouterAgent({
        name: "triage",
        routes: [
          new Route({
            agentName: "billing-agent",
            description: "billing refunds",
            condition: "refund",
          }),
          new Route({ agentName: "technical-agent", description: "bugs errors", condition: "bug" }),
        ],
        routerConfig: new RouterConfig({ routingStrategy: "rule_based" }),
      });
      const runner = new AgentRunner();
      runner.registerAgent(billing);
      runner.registerAgent(technical);

      await router.execute(
        "I need a refund please",
        runner,
        createRunContext({ runId: "e2e-wf-router" }),
      );
      const store = getTraceStore();
      const parent = await store.get("e2e-wf-router");
      expect(parent?.rootAgent).toBe("triage");
      const kinds = new Set(parent?.steps.map((s) => s.kind));
      expect(kinds).toContain("routing");
      expect(new Set(parent?.steps.map((s) => s.agentName))).toContain("billing-agent");

      const routeStep = parent?.steps.find((s) => s.kind === "routing");
      if (!routeStep) throw new Error("no routing step");
      const forked = await runner.fork("e2e-wf-router", routeStep.stepId, {
        agent: router,
        override: { route: "technical-agent" },
        label: "re-route to technical",
      });
      const child = await store.get(forked.runId);
      expect(child?.parentRunId).toBe("e2e-wf-router");
      const childAgents = new Set(child?.steps.map((s) => s.agentName));
      expect(childAgents).toContain("technical-agent");
      expect(childAgents).not.toContain("billing-agent");

      await store.delete("e2e-wf-router");
      await store.delete(forked.runId);
    }),
  );
});
