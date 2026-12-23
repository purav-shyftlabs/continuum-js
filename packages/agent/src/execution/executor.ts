// Port of continuum/agent/execution/executor.py: the main non-streaming conversation loop (tool
// calls, handoffs, reasoning pass, structured output, NEED_TOOL fallback). Per-turn order of
// operations follows spec 01 §3.5; tool-call handling is in executor-turn.ts and the extra passes
// (reasoning, ReAct, structured output) in executor-passes.ts.
import {
  getLogger,
  isPlainObject,
  logContent,
  logOpts,
  type PolicyStore,
  pyDeepEqual,
  pySlice,
  pyStr,
  settings,
  useActivePolicy,
} from "@shyftlabs/continuum-core";
import { useRunCompressorIfEnabled } from "@shyftlabs/continuum-headroom";
import {
  type ChatOptions,
  isOutputSchema,
  LLMConfig,
  looksLikeJson,
  schemaPrompt,
  toOpenaiResponseFormat,
} from "@shyftlabs/continuum-llm";
import { getMetricsCollector, SpanScope, truncateData } from "@shyftlabs/continuum-observability";
import { toolName } from "@shyftlabs/continuum-tools/attention";
import type { BaseAgent } from "../base.js";
import { MaxTurnsExceededError, StructuredOutputError } from "../exceptions.js";
import type { IExecutor } from "../interfaces/executor-interface.js";
import type { IHandoffExecutor } from "../interfaces/handler-interface.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import type { ToolExecutionSummary } from "../types/tool-summary.js";
import { TokenUsage } from "../types/usage.js";
import { messageToDict } from "../utils/message-utils.js";
import { tcName, tcToDict } from "../utils/tool-call.js";
import {
  catalogueInsertIndex,
  type ExecutorLLMResponse,
  enrichConfigForGateway,
  logJsonMode,
  mergeToolSummaries,
  neededToolName,
  usageWithModel,
} from "./executor-helpers.js";
import {
  executeReactLoop,
  executeReactTool,
  type LoopState,
  resolveStructuredOutput,
  runReasoningPass,
  structuredFormatCall,
} from "./executor-passes.js";
import { parseReactAction, type ReactAction, truncateBeforeObservation } from "./executor-react.js";
import { handleToolCalls, type TurnSpan } from "./executor-turn.js";
import { pyTruthy } from "./format.js";
import { CACHE_BREAKPOINT_KEY } from "./prompt-blocks.js";
import { captureSnapshot, recordLlmTurn } from "./trace-capture.js";

const logger = getLogger("continuum.agent.execution.executor");

type Dict = Record<string, unknown>;

/** The LLM client surface the executor calls (an `LLMClient`, or a test double). */
export interface ExecutorLLMClient {
  chat(messages: Dict[], options?: ChatOptions): Promise<ExecutorLLMResponse>;
}

/** The tool handler surface the executor calls (a `ToolHandler`). */
export interface ExecutorToolHandler {
  executeToolsBatch(
    agent: BaseAgent,
    toolCalls: unknown[],
    context: RunContext,
    toolSummary?: ToolExecutionSummary | null,
  ): Promise<Dict[]>;
}

/** The handoff executor surface (a `HandoffExecutor`; `setExecutor` back-wires recursion). */
export type ExecutorHandoffExecutor = Pick<IHandoffExecutor, "executeHandoff"> & {
  setExecutor?(executor: Pick<IExecutor, "executeLoop"> | null): void;
};

/** Constructor options of {@link Executor}. */
export interface ExecutorOptions {
  /** LLM client for model calls. */
  llmClient?: ExecutorLLMClient | null;
  /** Tool handler for tool execution. */
  toolHandler?: ExecutorToolHandler | null;
  /** Handoff executor for agent handoffs. */
  handoffExecutor?: ExecutorHandoffExecutor | null;
}

/** Core executor for agent runs: the main conversation loop with tool calls and handoffs. */
export class Executor implements IExecutor {
  _llmClient: ExecutorLLMClient | null;
  _toolHandler: ExecutorToolHandler | null;
  _handoffExecutor: ExecutorHandoffExecutor | null;

  constructor(options: ExecutorOptions = {}) {
    this._llmClient = options.llmClient ?? null;
    this._toolHandler = options.toolHandler ?? null;
    this._handoffExecutor = options.handoffExecutor ?? null;
    // Set the executor reference in the handoff executor for recursive execution.
    this._handoffExecutor?.setExecutor?.(this);
  }

  /** The LLM client; throws when none was provided. */
  get llmClient(): ExecutorLLMClient {
    if (!this._llmClient) throw new Error("LLMClient not provided to Executor");
    return this._llmClient;
  }

  /**
   * Execute the main conversation loop. Publishes the agent's policy context (for the data-label
   * model-routing gate) and a per-run Headroom compressor for the loop's duration, so every nested
   * `llmClient.chat()` is gated; a handoff re-enters this for the new agent. `startTurn` (TS-only)
   * continues a resumed run's turn count and skips the reasoning pass it already made.
   */
  executeLoop(
    agent: BaseAgent,
    messages: Dict[],
    context: RunContext,
    runState: RunState,
    startTurn = 0,
  ): Promise<AgentResponse> {
    // Python passes `getattr(agent, "policy_store", None)` through, None included.
    const store = (agent.policyStore ?? null) as PolicyStore;
    return useActivePolicy(store, agent.name, context, () =>
      useRunCompressorIfEnabled(() =>
        this._executeLoopImpl(agent, messages, context, runState, startTurn),
      ),
    );
  }

  /** The loop body of {@link Executor.executeLoop}. */
  async _executeLoopImpl(
    agent: BaseAgent,
    messages: Dict[],
    context: RunContext,
    runState: RunState,
    startTurn = 0,
  ): Promise<AgentResponse> {
    // Summaries are capped to max_turns to prevent unbounded growth in long-running agents.
    const st: LoopState = {
      turn: startTurn,
      totalUsage: new TokenUsage(),
      summaries: [],
      maxSummaries: context.maxTurns,
    };

    // Two-pass reasoning: a silent think-first call before the main loop.
    if (agent.config?.reasoningMode && startTurn === 0) {
      const [text, usage] = await this._runReasoningPass(messages, agent, context);
      messages.push({ role: "system", content: `<reasoning>\n${text}\n</reasoning>` });
      st.totalUsage = st.totalUsage.add(usage);
      logger.info(
        "🧠 Reasoning pass completed for agent %s (%s tokens)",
        agent.name,
        usage.totalTokens,
      );
    }

    while (st.turn < context.maxTurns) {
      st.turn += 1;
      runState.turnCount = st.turn;
      const span = new SpanScope(`turn.${st.turn}`, {
        input: truncateData({
          turn: st.turn,
          message_count: messages.length,
          last_message_role: messages.length > 0 ? (messages.at(-1)?.role ?? null) : null,
        }),
        metadata: { agent_name: agent.name, turn_number: st.turn, max_turns: context.maxTurns },
      });
      const done = await span.runAsync((turnSpan) =>
        this._runTurn(agent, messages, context, runState, st, turnSpan),
      );
      if (done !== null) return done;
    }

    throw new MaxTurnsExceededError({
      maxTurns: context.maxTurns,
      currentTurn: st.turn,
      agentName: agent.name,
      runId: context.runId,
    });
  }

  /** One turn: LLM call, recording, then tool processing or the final answer (`null` = go on). */
  async _runTurn(
    agent: BaseAgent,
    messages: Dict[],
    context: RunContext,
    runState: RunState,
    st: LoopState,
    turnSpan: TurnSpan,
  ): Promise<AgentResponse | null> {
    const meta = context.metadata;
    // Filtered tools set by the message builder via apply_tool_attention.
    const filtered = meta ? meta._filtered_tools : null;
    const tools = (pyTruthy(filtered) ? filtered : agent.getToolsForLlm()) as Dict[];
    const toolNames = tools.map((t) => {
      const fn = isPlainObject(t.function) ? t.function : {};
      return Object.hasOwn(fn, "name") ? fn.name : "";
    });
    turnSpan.addMetadata("available_tools", toolNames.slice(0, 20));

    // Phase 1: the tool catalogue goes after the stable prefix, before history. Ephemeral: it is
    // not added to `messages` (session history).
    const phase1 = meta ? meta.tool_summary_message : null;
    let llmMessages = messages;
    if (pyTruthy(phase1)) {
      const at = catalogueInsertIndex(messages, meta ? meta[CACHE_BREAKPOINT_KEY] : null);
      llmMessages = [...messages.slice(0, at), phase1 as Dict, ...messages.slice(at)];
    }

    let response: ExecutorLLMResponse;
    try {
      [response, llmMessages] = await this._callLlm(agent, context, tools, llmMessages);
    } catch (e) {
      turnSpan.setError(pyStr(e));
      throw e;
    }

    // Usage attributed to the RESOLVED model, so per-model metering works under the gateway.
    const u = response.usage;
    if (u != null) {
      st.totalUsage = st.totalUsage.add(usageWithModel(response, agent.model));
      turnSpan.addMetadata("tokens", {
        prompt: u.prompt_tokens,
        completion: u.completion_tokens,
        total: u.total_tokens,
      });
      getMetricsCollector()._addTokenUsage(`turn_${st.turn}_llm`, {
        prompt_tokens: u.prompt_tokens || 0,
        completion_tokens: u.completion_tokens || 0,
        model: agent.model,
      });
    }

    // Decision trace: checkpoint the messages SENT this turn (the fork resume point) BEFORE the
    // assistant output is appended, and read this agent's own handoff stack per turn.
    const recorder = context.recorder;
    const agentStack = runState.getAgentStackSnapshot();
    const snapshot = captureSnapshot(recorder, llmMessages);

    const toolCalls = response.tool_calls ?? [];
    const assistantMsg: Dict = { role: "assistant", content: response.content ?? null };
    if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls.map((tc) => tcToDict(tc));
    messages.push(assistantMsg);
    runState.messages = messages.map((m) => messageToDict(m));

    const llmStepId = recordLlmTurn(recorder, agent.name, st.turn, {
      content: response.content ?? null,
      hasToolCalls: toolCalls.length > 0,
      usage: u
        ? {
            promptTokens: u.prompt_tokens,
            completionTokens: u.completion_tokens,
            totalTokens: u.total_tokens,
          }
        : null,
      snapshot,
      agentStack,
      dataLabels: context.dataLabels,
    });

    if (response.model && settings.smartGatewayUrl) {
      logger.info("🎯 Gateway selected model: %s", response.model);
    }
    if (toolCalls.length === 0) {
      logger.debug(
        "💬 LLM response (no tool calls) on turn %s: content=%s, messages_in_context=%s",
        st.turn,
        logContent(response.content || ""),
        messages.length,
      );
    } else {
      logger.info(
        "🔧 LLM response (with %s tool calls) on turn %s: %s",
        toolCalls.length,
        st.turn,
        toolCalls.map((tc) => tcName(tc)).join(", "),
      );
      return handleToolCalls(this, {
        agent,
        messages,
        context,
        runState,
        st,
        turnSpan,
        toolCalls,
        llmStepId,
        agentStack,
      });
    }
    return this._finishTurn(agent, messages, context, st, turnSpan, response.content ?? null);
  }

  /** The turn's LLM call, with the structured-output constraint and the NEED_TOOL retry. */
  async _callLlm(
    agent: BaseAgent,
    context: RunContext,
    tools: Dict[],
    llmMessages: Dict[],
  ): Promise<[ExecutorLLMResponse, Dict[]]> {
    let config = enrichConfigForGateway(LLMConfig.fromAgentConfig(agent), context);
    if (agent.enableJsonMode) logJsonMode(agent);

    // Structured output constrains THIS call only when the agent has no tools (every call is then
    // a final answer); tool agents get a separate formatting call after the loop.
    const schema = agent.outputSchema;
    if (isOutputSchema(schema) && agent.getToolsForLlm().length === 0) {
      config = config.withOverrides({ responseFormat: toOpenaiResponseFormat(schema) });
      llmMessages = [...llmMessages, { role: "system", content: schemaPrompt(schema) }];
    }

    // autoSession=false: the executor manages the message loop, including tool calls.
    const call = (withTools: Dict[] | null): Promise<ExecutorLLMResponse> =>
      this.llmClient.chat(llmMessages, {
        tools: withTools,
        config,
        sessionId: context.sessionId,
        traceMetadata: context.sessionId ? { session_id: context.sessionId } : null,
        autoSession: false,
        priority: context.priority,
        stagePriority: agent.config ? agent.config.stagePriority : 5,
      });
    let response = await call(tools.length > 0 ? tools : null);

    // NEED_TOOL fallback: the LLM signals a missing tool; expand the tool set and retry once.
    if (response.content?.includes("NEED_TOOL:")) {
      const needed = neededToolName(response.content);
      const extra = agent.getToolsForLlm().filter((t) => toolName(t) === needed);
      if (extra.length > 0) {
        logger.info("tool-attention fallback: adding %s and retrying", needed);
        const expanded = [...tools, ...extra.filter((t) => !tools.some((x) => pyDeepEqual(x, t)))];
        const meta = context.metadata;
        if (meta != null) {
          const promoted = (meta.promoted_tools ?? new Set<string>()) as Iterable<string>;
          meta.promoted_tools = new Set([...promoted, needed]);
          // Persist the expanded tools so subsequent turns include this tool.
          meta._filtered_tools = expanded;
        }
        response = await call(expanded);
      }
    }
    return [response, llmMessages];
  }

  /** The final turn (no tool calls): structured output, the response, the tool summary. */
  async _finishTurn(
    agent: BaseAgent,
    messages: Dict[],
    context: RunContext,
    st: LoopState,
    turnSpan: TurnSpan,
    content: string | null,
  ): Promise<AgentResponse> {
    turnSpan.setOutput({ response_preview: pySlice(content || "", 0, 200), final_turn: true });
    const merged = mergeToolSummaries(st.summaries);

    let structuredOutput: unknown = null;
    let structuredOutputError: string | null = null;
    const schema = agent.outputSchema;
    if (isOutputSchema(schema)) {
      [structuredOutput, structuredOutputError] = await this._resolveStructuredOutput(
        agent,
        messages,
        content,
        context,
      );
      if (structuredOutput !== null) {
        logger.info(
          "✅ structured_output ready for agent %s (%s)",
          agent.name,
          schema.name,
          logOpts({ extra: { agent_name: agent.name } }),
        );
      } else if (agent.outputSchemaStrict) {
        throw new StructuredOutputError({
          schemaName: schema.name,
          reason: structuredOutputError || "no valid structured output",
          agentName: agent.name,
          runId: context.runId,
          traceId: context.traceId,
        });
      } else {
        // A validation error quotes the value that failed, i.e. the model's own answer.
        logger.warning(
          "⚠️ structured_output unavailable for agent %s: %s",
          agent.name,
          logContent(structuredOutputError),
          logOpts({
            extra: {
              agent_name: agent.name,
              output_schema: schema.name,
              error: logContent(structuredOutputError),
            },
          }),
        );
      }
    } else if (agent.enableJsonMode && content && !looksLikeJson(content)) {
      logger.warning("⚠️ JSON mode enabled but response is not valid JSON for agent %s", agent.name);
    }

    const agentResponse = new AgentResponse({
      content: content || "",
      structuredOutput,
      structuredOutputError,
      agentName: agent.name,
      status: ResponseStatus.SUCCESS,
      usage: st.totalUsage,
      turnCount: st.turn,
      messages,
    });
    // Tool summary in metadata, for session storage.
    if (merged && !merged.isEmpty() && context.metadata != null) {
      context.metadata.tool_execution_summary = merged.toDict();
    }
    return agentResponse;
  }

  /** A silent think-first call: `[reasoningText, usage]`, injected as a `<reasoning>` message. */
  _runReasoningPass(
    messages: Dict[],
    agent: BaseAgent,
    context: RunContext,
  ): Promise<[string, TokenUsage]> {
    return runReasoningPass(this, messages, agent, context);
  }

  /**
   * The text-mode ReAct (Reason+Act) loop.
   * @internal unused in 2.1.0 (react_mode uses the think tool); kept for API parity.
   */
  _executeReactLoop(
    agent: BaseAgent,
    messages: Dict[],
    context: RunContext,
    runState: RunState,
  ): Promise<AgentResponse> {
    return executeReactLoop(this, agent, messages, context, runState);
  }

  /** Parse a ReAct-format response into `[action, actionInput, finalAnswer]`. */
  _parseReactAction(content: string): ReactAction {
    return parseReactAction(content);
  }

  /** Strip a fabricated `Observation:` line the LLM wrote. */
  _truncateBeforeObservation(content: string): string {
    return truncateBeforeObservation(content);
  }

  /** Execute a single tool in ReAct mode and return its result as a string. */
  _executeReactTool(
    agent: BaseAgent,
    tool: string,
    toolArgs: Dict,
    context: RunContext,
  ): Promise<string> {
    return executeReactTool(this, agent, tool, toolArgs, context);
  }

  /** A validated `outputSchema` value, or `[null, reason]`. */
  _resolveStructuredOutput(
    agent: BaseAgent,
    baseMessages: Dict[],
    content: string | null,
    context: RunContext,
  ): Promise<[unknown, string | null]> {
    return resolveStructuredOutput(this, agent, baseMessages, content, context);
  }

  /** One dedicated, tool-free, schema-constrained call to format the answer. */
  _structuredFormatCall(
    agent: BaseAgent,
    baseMessages: Dict[],
    priorContent: string | null,
    error: string | null,
    context: RunContext,
  ): Promise<string | null> {
    return structuredFormatCall(this, agent, baseMessages, priorContent, error, context);
  }

  /** Merge multiple turn tool summaries into one. */
  _mergeToolSummaries(summaries: ToolExecutionSummary[]): ToolExecutionSummary | null {
    return mergeToolSummaries(summaries);
  }
}
