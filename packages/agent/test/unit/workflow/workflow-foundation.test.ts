// TS-only: the workflow foundation's TS-specific surface: every execute() carries the
// publishActivePolicy marker, AgentRunner is a WorkflowRunner, Sequential/Router count as workflow
// agents (a model_tier router stays on the smart-layer path), the factories' defaults, toDict
// keys, and the configuration errors. Byte-level behaviour is in conformance/fixtures/workflow.
import { settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { validateGateSettings as configGate } from "../../../src/config.js";
import {
  AgentConfigurationError,
  type AgentRunner,
  isRouterAgent,
  RouterConfig,
  SequentialConfig,
} from "../../../src/index.js";
import { isModelTierRouter, isWorkflowAgent } from "../../../src/runner/support.js";
import {
  createRouterAgent,
  createSequentialAgent,
  QUALITY_QUESTION,
  RouterAgent,
  SequentialAgent,
  validateGateSettings,
  type WorkflowRunner,
} from "../../../src/workflow/index.js";
import { agent, agentName, runs } from "./fake-runner.js";

// Compile-time: the real runner satisfies the interface orchestrators drive.
export const realRunnerIsAWorkflowRunner: (r: AgentRunner) => WorkflowRunner = (r) => r;

describe("workflow foundation (TS-only)", () => {
  it("marks every ported execute() as policy-publishing", () => {
    for (const cls of [SequentialAgent, RouterAgent]) {
      expect(
        (cls.prototype.execute as { publishesActivePolicy?: boolean }).publishesActivePolicy,
      ).toBe(true);
    }
  });

  it("dispatches workflow agents to execute(), except a model_tier router", () => {
    const seq = new SequentialAgent({ name: "seq", agents: [agent("a")] });
    const llmRouter = new RouterAgent({ name: "r" });
    const tierRouter = new RouterAgent({
      name: "t",
      routerConfig: new RouterConfig({ routingStrategy: "model_tier" }),
    });
    expect(isWorkflowAgent(seq)).toBe(true);
    expect(isWorkflowAgent(llmRouter)).toBe(true);
    expect(isRouterAgent(tierRouter) && isModelTierRouter(tierRouter)).toBe(true);
    expect(isWorkflowAgent(tierRouter)).toBe(false);
    expect(isRouterAgent(seq)).toBe(false);
  });

  it("keeps the factories' defaults", () => {
    fc.assert(
      fc.property(agentName, fc.array(agentName, { minLength: 1, maxLength: 3 }), (name, subs) => {
        const seq = createSequentialAgent(
          name,
          subs.map((s) => agent(s)),
        );
        expect(seq.sequentialConfig.passFullHistory).toBe(false);
        expect(seq.sequentialConfig.failStrategy).toBe("fail_fast");
        expect(seq.memoryAgent).toBeNull();
        const router = createRouterAgent(
          name,
          subs.map((s) => [s, `${s} things`]),
        );
        expect(router.routerConfig.routingStrategy).toBe("hybrid");
        expect(router.model).toBe(settings.defaultLlmModel);
        expect(router.routes.map((r) => r.agentName)).toEqual(subs);
        // Routing instructions are built when none are given.
        expect(router.instructions).toContain("Available specialist agents:");
      }),
      runs,
    );
  });

  it("serialises snake_case keys on top of BaseAgent.toDict", () => {
    const seq = new SequentialAgent({
      name: "seq",
      agents: [agent("a"), agent("b")],
      sequentialConfig: new SequentialConfig({ passFullHistory: true }),
    }).toDict();
    expect(seq).toMatchObject({
      name: "seq",
      agents: ["a", "b"],
      workflow_type: "sequential",
      sequential_config: { pass_full_history: true, fail_strategy: "fail_fast" },
    });
    const router = createRouterAgent("r", [["x", "X"]], { fallback: "g" }).toDict();
    expect(Object.keys(router).slice(-3)).toEqual([
      "routes",
      "fallback_agent_name",
      "router_config",
    ]);
    expect(router.fallback_agent_name).toBe("g");
  });

  it("rejects a pipeline without agents and skips BaseAgent's name rule", () => {
    expect(() => new SequentialAgent({ name: "seq" })).toThrow(AgentConfigurationError);
    expect(() => new SequentialAgent({ name: "", agents: [agent("a")] })).toThrow(
      "Agent name is required",
    );
    // Composite agents skip BaseAgent validation, as Python's __post_init__ override does.
    expect(new SequentialAgent({ name: "has space", agents: [agent("a")] }).name).toBe("has space");
    expect(() => new RouterAgent({ name: "has space" })).toThrow(AgentConfigurationError);
  });

  it("shares the gate validation and question with config", () => {
    expect(validateGateSettings).toBe(configGate);
    expect(QUALITY_QUESTION.kind).toBe("binary");
  });
});
