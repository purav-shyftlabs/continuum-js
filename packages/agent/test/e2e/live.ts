// Shared setup of the live e2e ports (tests/e2e/conftest.py and the per-file fixtures): the global
// container with the real providers, the key gate, the trace_checkpoint_enabled fixture and the
// fake-MCP-server agent factory. Live LLM, Redis and vector store come from settings, as in Python.
import "@shyftlabs/continuum-runtime"; // the global container
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-llm-anthropic/register";
import "@shyftlabs/continuum-session-redis"; // registers the "redis" session provider
import {
  type fakeMcpServer,
  hasLlmKey,
  overrideSettings,
  skipOnApiError,
} from "@shyftlabs/continuum-test-utils";
import { MCPUtil, ToolContextConfig, ToolExecutor } from "@shyftlabs/continuum-tools";
import { getTraceStore } from "@shyftlabs/continuum-trace";
import { onTestFinished, type TestContext } from "vitest";
import { AgentConfig, AgentMemoryConfig, AgentRunner, BaseAgent } from "../../src/index.js";

/**
 * `skip_if_no_api_key()` then the body under `@skip_on_api_error`. The skip happens inside the test
 * (not `describe.skipIf`) so `vitest list` still reports the test for the parity map.
 */
export const live =
  (fn: (ctx: TestContext) => unknown): ((ctx: TestContext) => Promise<void>) =>
  async (ctx) => {
    if (!hasLlmKey()) ctx.skip("No LLM API key configured");
    await skipOnApiError(fn)(ctx);
  };

/** `AgentMemoryConfig(search_memories=False, store_memories=False)`. */
export const noMemory = (): AgentMemoryConfig =>
  new AgentMemoryConfig({ searchMemories: false, storeMemories: false });

/** `AgentConfig(log_to_session=False, session_history_turns=0)` of the trace e2e files. */
export const noSession = (): AgentConfig =>
  new AgentConfig({ logToSession: false, sessionHistoryTurns: 0 });

/** The trace_checkpoint_enabled fixture: full traces with checkpoints in the real Redis store. */
export function traceCheckpointEnabled(): void {
  overrideSettings({
    decisionTraceEnabled: true,
    decisionTraceDetail: "full",
    decisionTraceStore: "redis",
    decisionTraceCheckpoint: true,
  });
  getTraceStore.cacheClear();
  onTestFinished(() => getTraceStore.cacheClear());
}

type Server = ReturnType<typeof fakeMcpServer>;

/** `_make_agent_with_tools`: a BaseAgent wired to a fake MCP server through a real ToolExecutor. */
export async function makeAgentWithTools(
  name: string,
  instructions: string,
  server: Server,
  { maxTurns = 10, logToSession = false }: { maxTurns?: number; logToSession?: boolean } = {},
): Promise<{ agent: BaseAgent; runner: AgentRunner }> {
  // The Python fakes carry a real ToolContextConfig(); the executor calls its methods.
  server.contextConfig = new ToolContextConfig() as never;
  await server.connect();
  const toolDefs = await MCPUtil.getFunctionTools(server as never);
  const executor = new ToolExecutor({ toolRegistry: new Map([[server as never, null]]) });
  await executor.initialize();
  const agent = new BaseAgent({
    name,
    instructions,
    tools: toolDefs,
    toolExecutor: executor,
    memoryConfig: noMemory(),
    config: new AgentConfig({ logToSession, maxTurns }),
  });
  return { agent, runner: new AgentRunner({ toolExecutor: executor }) };
}

/** A text CallToolResult. */
export const text = (
  t: string,
  isError = false,
): { content: { type: "text"; text: string }[]; isError: boolean } => ({
  content: [{ type: "text" as const, text: t }],
  isError,
});
