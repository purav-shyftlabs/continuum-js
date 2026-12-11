// Ported from tests/e2e/test_agent_handoffs.py @ continuum 2.1.0 (fa2f7de)
//
// Agent-to-agent handoffs through real LLM calls: routing to a specialist, history transfer, and
// agents_used tracking. Live LLM from settings, as in Python; every test skips without an LLM key
// (`skip_if_no_api_key`) or on a credential error (`@skip_on_api_error`).
import "@shyftlabs/continuum-runtime"; // the global container
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-llm-anthropic/register";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  BaseAgent,
  createRunContext,
  Handoff,
} from "@shyftlabs/continuum-agent";
import { hasLlmKey, skipOnApiError } from "@shyftlabs/continuum-test-utils";
import { describe, expect, it, type TestContext } from "vitest";

const live = (skip: TestContext["skip"], fn: () => Promise<void>) => {
  if (!hasLlmKey()) skip("No LLM API key configured");
  return skipOnApiError(fn)({ skip } as unknown as TestContext);
};
const memConfig = () => new AgentMemoryConfig({ searchMemories: false, storeMemories: false });
const config = (maxTurns: number) => new AgentConfig({ logToSession: false, maxTurns });

describe("TestAgentHandoff", () => {
  it("test_agent_hands_off_to_specialist", ({ skip }) =>
    live(skip, async () => {
      const billing = new BaseAgent({
        name: "billing-agent",
        instructions:
          "You are a billing specialist. You help with invoices, payments, and refunds. Be concise and professional.",
        memoryConfig: memConfig(),
        config: config(5),
      });
      const tech = new BaseAgent({
        name: "tech-agent",
        instructions:
          "You are a technical support specialist. You help with software bugs, errors, and technical issues. Be concise and professional.",
        memoryConfig: memConfig(),
        config: config(5),
      });
      const router = new BaseAgent({
        name: "router-agent",
        instructions:
          "You are a customer service router. Based on the user's question, hand off to the appropriate specialist:\n" +
          "- billing-agent: for payment, invoice, refund questions\n" +
          "- tech-agent: for technical issues, bugs, errors\n" +
          "Always hand off. Never try to answer yourself.",
        handoffs: [
          new Handoff({
            targetAgent: "billing-agent",
            description: "Handles billing, payments, invoices, and refunds",
          }),
          new Handoff({
            targetAgent: "tech-agent",
            description: "Handles technical issues, bugs, and software errors",
          }),
        ],
        memoryConfig: memConfig(),
        config: config(3),
      });
      const runner = new AgentRunner({
        agentRegistry: { "router-agent": router, "billing-agent": billing, "tech-agent": tech },
      });
      const response = await runner.run(
        router,
        "I need a refund for my last payment. Order #12345.",
        { context: createRunContext({ runId: "e2e-handoff-billing" }) },
      );
      expect(["success", "handoff"]).toContain(response.status);
      expect(
        response.agentsUsed.includes("billing-agent") ||
          response.agentsUsed.includes("router-agent"),
      ).toBe(true);
      if (response.content) expect(response.content.length).toBeGreaterThan(0);
    }));
});

describe("TestHandoffHistoryTransfer", () => {
  it("test_specialist_gets_context_from_router", ({ skip }) =>
    live(skip, async () => {
      const helper = new BaseAgent({
        name: "helper-agent",
        instructions:
          "You are a helpful assistant. You were transferred this conversation. Answer the user's question based on the conversation context. Be concise.",
        memoryConfig: memConfig(),
        config: config(3),
      });
      const triage = new BaseAgent({
        name: "triage-agent",
        instructions:
          "You are a triage agent. For any question, hand off to helper-agent. Pass along all context.",
        handoffs: [
          new Handoff({
            targetAgent: "helper-agent",
            description: "General purpose helper for all questions",
            transferHistory: true,
          }),
        ],
        memoryConfig: memConfig(),
        config: config(3),
      });
      const runner = new AgentRunner({
        agentRegistry: { "triage-agent": triage, "helper-agent": helper },
      });
      const response = await runner.run(
        triage,
        "My account email is john@example.com and I can't log in. Error code E-403.",
        { context: createRunContext({ runId: "e2e-handoff-history" }) },
      );
      expect(["success", "handoff"]).toContain(response.status);
      expect(
        response.agentsUsed.includes("helper-agent") ||
          response.agentsUsed.includes("triage-agent"),
      ).toBe(true);
      if (response.content) expect(response.content.length).toBeGreaterThan(0);
    }));
});

describe("TestHandoffTracking", () => {
  it("test_agents_used_tracks_all_agents", ({ skip }) =>
    live(skip, async () => {
      const responder = new BaseAgent({
        name: "responder-agent",
        instructions: "You answer questions concisely.",
        memoryConfig: memConfig(),
        config: config(3),
      });
      const dispatcher = new BaseAgent({
        name: "dispatcher-agent",
        instructions: "Hand off every question to responder-agent immediately.",
        handoffs: [
          new Handoff({ targetAgent: "responder-agent", description: "Answers all questions" }),
        ],
        memoryConfig: memConfig(),
        config: config(3),
      });
      const runner = new AgentRunner({
        agentRegistry: { "dispatcher-agent": dispatcher, "responder-agent": responder },
      });
      const response = await runner.run(dispatcher, "What is the speed of light?", {
        context: createRunContext({ runId: "e2e-agents-used" }),
      });
      expect(response.content).not.toBeNull();
      expect(response.agentsUsed).toContain("dispatcher-agent");
    }));
});
