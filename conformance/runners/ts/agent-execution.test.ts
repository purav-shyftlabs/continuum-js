// agent-execution conformance (01-WP4): fixtures/agent-execution against @shyftlabs/continuum-agent's
// MessageBuilder.prepareMessages (block order) and HandoffExecutor.executeHandoff (check order and
// strings), spec 01 sections 3.6 and 3.9.
import {
  AccessPolicy,
  compareCodePoints,
  InputBlockedError,
  PolicyStore,
} from "@shyftlabs/continuum-core";
import { ContextManagementConfig } from "@shyftlabs/continuum-llm";
import { ToolContextState, type ToolExecutor } from "@shyftlabs/continuum-tools";
import { BaseAgent } from "../../../packages/agent/src/base.js";
import { AgentConfig, AgentMemoryConfig } from "../../../packages/agent/src/config.js";
import { MemoryReviewRequiredError } from "../../../packages/agent/src/exceptions.js";
import { HandoffExecutor } from "../../../packages/agent/src/execution/handoff-executor.js";
import {
  CACHE_BREAKPOINT_KEY,
  MessageBuilder,
} from "../../../packages/agent/src/execution/message-builder.js";
import { HandoffManager } from "../../../packages/agent/src/handoff/index.js";
import {
  AgentResponse,
  Handoff,
  ResponseStatus,
  RunContext,
  RunState,
} from "../../../packages/agent/src/types.js";
import { defineArea } from "./cases.js";

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;
type Dict = Record<string, unknown>;

/** The generator's scripted scanners, named `scan_<i>` like the Python functions. */
function buildScanners(specs: Any[], seen: string[]) {
  return specs.map((s, i) => {
    const scanner = (t: string): [string, boolean, string | null] => {
      seen.push(t);
      if (s.kind === "raise") throw Object.assign(new Error(s.arg), { name: "RuntimeError" });
      if (s.kind === "rewrite") return [t + s.arg, true, null];
      if (s.kind === "block") return [t, false, s.arg];
      if (s.kind === "block-empty") return [t, false, null];
      return [t, true, null];
    };
    return Object.defineProperty(scanner, "name", { value: `scan_${i}` });
  });
}

async function prepare(i: Any): Promise<unknown> {
  const seen: string[] = [];
  const agent = new BaseAgent({
    name: "builder",
    instructions: i.instructions,
    tools: i.tools,
    config: new AgentConfig({
      reactMode: i.react_mode,
      inputSanitization: i.input_sanitization,
      sessionHistoryTurns: i.session_history_turns,
      ragContext: i.rag_context,
      inputScanners: buildScanners(i.scanners, seen),
      contextManagement: new ContextManagementConfig({ enabled: false }),
    }),
    memoryConfig: new AgentMemoryConfig({ searchMemories: i.search_memories }),
  });
  const state = new ToolContextState();
  for (const [ns, key, value] of i.tool_context) state.set(ns, key, value);
  const queries: string[] = [];
  const calls: unknown[] = [];
  const memoryService = {
    async retrieveMemories(_a: unknown, query: string): Promise<Dict[]> {
      queries.push(query);
      if (i.memory_error === "fail") throw new Error("memory backend down");
      if (i.memory_error === "review") {
        throw new MemoryReviewRequiredError({ memoryIds: ["row-1"], labels: ["external"] });
      }
      return i.memories;
    },
  };
  const sessionService = {
    async getConversationHistory(sessionId: string, limit = 20): Promise<Dict[]> {
      calls.push([sessionId, limit]);
      return i.history.map((m: Dict) => ({ ...m }));
    },
  };
  const executor = { namespacesKeptOutOfPrompt: () => new Set<string>(i.hidden) };
  const ctx = new RunContext({ runId: "run-1", sessionId: i.session_id, isHandoff: i.is_handoff });
  if (i.pipeline_context !== null) ctx.metadata.pipeline_context = i.pipeline_context;
  const out = { memory_queries: queries, history_calls: calls, scanned: seen };
  try {
    const [messages, index] = await new MessageBuilder({
      memoryService,
      sessionService,
    }).prepareMessages(agent, i.input, ctx, state, executor as unknown as ToolExecutor);
    const tools = (ctx.metadata._filtered_tools as Dict[]).map((t) => (t.function as Dict).name);
    return {
      ...out,
      messages,
      index,
      breakpoint: ctx.metadata[CACHE_BREAKPOINT_KEY] ?? null,
      filtered_tools: tools,
    };
  } catch (e) {
    if (e instanceof InputBlockedError) {
      return { ...out, blocked: { message: e.message, context: e.context } };
    }
    if (e instanceof MemoryReviewRequiredError)
      return { ...out, raised: "MemoryReviewRequiredError" };
    throw e;
  }
}

async function handoff(i: Any): Promise<unknown> {
  const seen: string[] = [];
  const calls: unknown[] = [];
  const inner = {
    async executeLoop(agent: BaseAgent, messages: Dict[], context: RunContext) {
      calls.push({
        messages,
        context: {
          run_id: context.runId,
          session_id: context.sessionId,
          max_turns: context.maxTurns,
          is_handoff: context.isHandoff,
          data_labels: [...context.dataLabels].sort(compareCodePoints),
          agent_stack: context.agentStack,
          disable_memory_writes: context.disableMemoryWrites,
          metadata: context.metadata,
          tags: context.tags,
          priority: context.priority,
        },
      });
      if (i.fails) throw Object.assign(new Error(i.fails), { name: "RuntimeError" });
      return new AgentResponse({
        content: `done:${agent.name}`,
        agentName: agent.name,
        status: ResponseStatus.SUCCESS,
      });
    },
  };
  const he = new HandoffExecutor({
    handoffManager: i.no_manager ? null : new HandoffManager({ maxDepth: i.max_depth }),
    agentRegistry: {},
    executor: i.no_executor ? null : inner,
  });
  const source = new BaseAgent({
    name: i.source,
    instructions: "route",
    handoffs: i.declared ? [new Handoff({ targetAgent: i.target, description: "" })] : [],
  });
  if (i.deny) {
    const store = new PolicyStore();
    store.addPolicy(
      new AccessPolicy({
        name: "no-handoff",
        subjects: i.deny.subjects,
        resources: [`handoff:${i.target}`],
        effect: "deny",
        denialMessage: i.deny.message,
      }),
    );
    source.policyStore = store;
  }
  if (i.registered) {
    he.registerAgent(
      new BaseAgent({
        name: i.target,
        instructions: "work",
        config: new AgentConfig({ inputScanners: buildScanners(i.scanners, seen) }),
      }),
    );
  }
  const ctx = new RunContext({
    runId: "run-1",
    sessionId: i.session_id,
    maxTurns: i.max_turns,
    dataLabels: new Set(i.labels),
    disableMemoryWrites: i.disable_memory_writes,
  });
  const rs = new RunState({ runId: "run-1" });
  for (const n of i.stack) rs.pushAgent(n);
  rs.turnCount = i.turn_count;
  const call = { id: "tc-1", function: { name: `handoff_to_${i.target}`, arguments: i.args } };
  let result: Awaited<ReturnType<HandoffExecutor["executeHandoff"]>>;
  try {
    result = await he.executeHandoff(source, i.target, call, i.messages, ctx, rs);
  } catch (e) {
    return { crash: (e as Error).message };
  }
  return {
    success: result.success,
    error: result.error,
    from_agent: result.fromAgent,
    to_agent: result.toAgent,
    returned_to_parent: result.returnedToParent,
    response: result.response ? result.response.content : null,
    stack: rs.agentStack,
    current_agent: rs.currentAgent,
    chain: rs.handoffChain.map((h) => h.to_agent ?? null),
    scanned: seen,
    calls,
  };
}

defineArea("agent-execution", { "prepare-messages": prepare, handoff });
