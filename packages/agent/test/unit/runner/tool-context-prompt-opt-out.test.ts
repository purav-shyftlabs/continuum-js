// Ported from tests/unit/tools/test_tool_context_prompt_opt_out.py @ continuum 2.1.0 (fa2f7de)
// A server that sets injectIntoSystemPrompt=false keeps its captured tool-context values (and the
// "session already exists" instruction that refers to them) out of the system prompt, and the
// runner hands prepareMessages the executor that will run the agent's tools. The state and executor
// classes are ported in packages/tools/test/unit.
import {
  type MCPServer,
  ToolContextConfig,
  ToolContextState,
  ToolExecutor,
} from "@shyftlabs/continuum-tools";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  AgentResponse,
  BaseAgent,
  createRunContext,
  MessageBuilder,
  ResponseStatus,
} from "../../../src/index.js";
import { makeRunner } from "./runner-fakes.js";

const CART = "tl:conv-4f1a";
const ORDER = "ord-7781";

const SHOP_TOOL = {
  type: "function",
  function: {
    name: "shop__view_cart",
    description: "View the cart",
    parameters: { type: "object", properties: { session_id: { type: "string" } } },
  },
};

const server = (name: string, inject = true, namespace: string | null = null): MCPServer =>
  ({
    name,
    nameIsDerived: false,
    useStructuredContent: false,
    contextConfig: new ToolContextConfig({ injectIntoSystemPrompt: inject, namespace }),
    listTools: vi.fn(async () => []),
    callTool: vi.fn(),
  }) as unknown as MCPServer;

const executor = (...servers: MCPServer[]): ToolExecutor =>
  new ToolExecutor({ toolRegistry: new Map(servers.map((s) => [s, null])) });

function state(namespaces: Record<string, Record<string, string>>): ToolContextState {
  const s = new ToolContextState();
  for (const [namespace, variables] of Object.entries(namespaces)) {
    for (const [name, value] of Object.entries(variables)) s.set(namespace, name, value);
  }
  return s;
}

function agent(): BaseAgent {
  const a = new BaseAgent({
    name: "shopper",
    instructions: "agent prompt",
    config: new AgentConfig(),
  });
  a.tools = [SHOP_TOOL as never];
  return a;
}

async function systemText(s: ToolContextState, ex: ToolExecutor | null): Promise<string> {
  const [messages] = await new MessageBuilder().prepareMessages(
    agent(),
    "what's in my cart?",
    createRunContext(),
    s,
    ex,
  );
  return messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
}

describe("TestThePromptHonoursTheFlag", () => {
  it("test_an_opted_out_server_values_do_not_reach_the_model", async () => {
    const text = await systemText(
      state({ shop: { session_id: CART } }),
      executor(server("shop", false)),
    );
    expect(text).not.toContain(CART);
    expect(text).not.toContain("Current tool context");
  });

  it("test_nor_does_the_session_exists_instruction", async () => {
    // It refers to a session id the model was not shown.
    const text = await systemText(
      state({ shop: { session_id: CART } }),
      executor(server("shop", false)),
    );
    expect(text).not.toContain("A session already exists");
  });

  it("test_the_instruction_follows_only_the_shown_namespaces", async () => {
    const s = state({ shop: { session_id: CART }, orders: { order_id: ORDER } });
    const text = await systemText(s, executor(server("shop", false), server("orders")));
    expect(text).toContain(ORDER);
    expect(text).not.toContain(CART);
    expect(text, "the only session id is hidden").not.toContain("A session already exists");
  });

  it("test_the_default_still_injects", async () => {
    // The case the injection exists for must not regress.
    const text = await systemText(state({ shop: { session_id: CART } }), executor(server("shop")));
    expect(text).toContain(CART);
    expect(text).toContain("A session already exists");
  });
});

describe("TestTheRunnerPassesTheExecutorItUses", () => {
  it("test_the_agents_executor_reaches_prepare_messages", async () => {
    const runner = makeRunner();
    const spy = vi
      .spyOn(runner._messageBuilder, "prepareMessages")
      .mockImplementation(async () => [[], 0]);
    vi.spyOn(runner._executor, "executeLoop").mockImplementation(
      async (a) =>
        new AgentResponse({ content: "ok", agentName: a.name, status: ResponseStatus.SUCCESS }),
    );
    vi.spyOn(runner._finalizer, "finalize").mockImplementation(async () => undefined);
    const a = agent();
    a.toolExecutor = executor(server("shop", false));
    await runner.run(a, "hello", { context: createRunContext() });
    expect(spy.mock.calls[0]?.[4]).toBe(a.toolExecutor);
  });
});
