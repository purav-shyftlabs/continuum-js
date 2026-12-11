// The extra LLM passes of continuum/agent/execution/executor.py: the reasoning pass, the text-mode
// ReAct loop (unused in 2.1.0, kept for parity) and structured-output resolution.
import { getLogger, logContent, pyJsonDumps, pySlice, pyStr } from "@shyftlabs/continuum-core";
import {
  coerceAndValidate,
  isOutputSchema,
  LLMConfig,
  schemaPrompt,
  toOpenaiResponseFormat,
} from "@shyftlabs/continuum-llm";
import type { BaseAgent } from "../base.js";
import { MaxTurnsExceededError } from "../exceptions.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import type { ToolExecutionSummary } from "../types/tool-summary.js";
import { TokenUsage } from "../types/usage.js";
import { messageToDict } from "../utils/message-utils.js";
import type { Executor } from "./executor.js";
import {
  enrichConfigForGateway,
  MAX_STRUCTURED_OUTPUT_RETRIES,
  usageWithModel,
} from "./executor-helpers.js";
import { parseReactAction, truncateBeforeObservation } from "./executor-react.js";

const logger = getLogger("continuum.agent.execution.executor");

type Dict = Record<string, unknown>;

/** Mutable state of one `executeLoop` run. */
export interface LoopState {
  turn: number;
  totalUsage: TokenUsage;
  summaries: ToolExecutionSummary[];
  /** The summary cap: `context.maxTurns` at loop start. */
  maxSummaries: number;
}

const stagePriority = (agent: BaseAgent): number => (agent.config ? agent.config.stagePriority : 5);

/** A silent think-first call: `[reasoningText, usage]`; not shown to the user. */
export async function runReasoningPass(
  ex: Executor,
  messages: Dict[],
  agent: BaseAgent,
  context: RunContext,
): Promise<[string, TokenUsage]> {
  const reasoningMessages = [
    ...messages,
    {
      role: "user",
      content:
        "Before responding to the user, think step-by-step about how to best " +
        "answer the request. Lay out your reasoning clearly.",
    },
  ];
  const config = enrichConfigForGateway(LLMConfig.fromAgentConfig(agent), context);
  config.maxTokens = 512;
  const response = await ex.llmClient.chat(reasoningMessages, {
    config,
    sessionId: context.sessionId,
    autoSession: false,
    priority: context.priority,
    stagePriority: stagePriority(agent),
  });
  // Attributed to the resolved model, like the main turn loop.
  const usage = response.usage != null ? usageWithModel(response, agent.model) : new TokenUsage();
  return [response.content || "", usage];
}

/**
 * The ReAct (Reason+Act) loop: the LLM writes `Thought/Action/Action Input` as text, the named tool
 * runs and its result comes back as `Observation:`, until `Action: Final Answer`.
 * @internal unused in 2.1.0.
 */
export async function executeReactLoop(
  ex: Executor,
  agent: BaseAgent,
  messages: Dict[],
  context: RunContext,
  runState: RunState,
): Promise<AgentResponse> {
  let turn = 0;
  let totalUsage = new TokenUsage();
  const done = (content: string): AgentResponse =>
    new AgentResponse({
      content,
      agentName: agent.name,
      status: ResponseStatus.SUCCESS,
      usage: totalUsage,
      turnCount: turn,
      messages,
    });

  while (turn < context.maxTurns) {
    turn += 1;
    runState.turnCount = turn;
    const config = enrichConfigForGateway(LLMConfig.fromAgentConfig(agent), context);
    // ReAct does NOT use function calling: the LLM writes actions as plain text.
    const response = await ex.llmClient.chat(messages, {
      tools: null,
      config,
      sessionId: context.sessionId,
      autoSession: false,
      priority: context.priority,
      stagePriority: stagePriority(agent),
    });
    if (response.usage != null) totalUsage = totalUsage.add(usageWithModel(response, agent.model));

    const content = response.content || "";
    const [action, actionInput, finalAnswer] = parseReactAction(content);
    logger.info("🔄 ReAct turn %s: action=%r", turn, action);

    if (finalAnswer !== null) {
      messages.push({ role: "assistant", content });
      runState.messages = messages.map((m) => messageToDict(m));
      return done(finalAnswer);
    }
    // No action parsed: the whole response is the final answer.
    if (action === null) {
      messages.push({ role: "assistant", content });
      return done(content);
    }
    // Action: Reason — the LLM uses its own knowledge, no tool call needed.
    if (action.toLowerCase() === "reason") {
      messages.push({ role: "assistant", content });
      runState.messages = messages.map((m) => messageToDict(m));
      continue;
    }
    messages.push({ role: "assistant", content: truncateBeforeObservation(content) });
    const observation = await executeReactTool(ex, agent, action, actionInput ?? {}, context);
    logger.info("✅ ReAct observation for '%s': %s", action, logContent(observation));
    messages.push({ role: "user", content: `Observation: ${observation}` });
    runState.messages = messages.map((m) => messageToDict(m));
  }

  throw new MaxTurnsExceededError({
    maxTurns: context.maxTurns,
    currentTurn: turn,
    agentName: agent.name,
    runId: context.runId,
  });
}

/** Execute one tool in ReAct mode and return its result as a string. */
export async function executeReactTool(
  ex: Executor,
  agent: BaseAgent,
  tool: string,
  toolArgs: Dict,
  context: RunContext,
): Promise<string> {
  const tc = {
    id: `react_${tool}_${pySlice(context.runId, 0, 8)}`,
    type: "function",
    function: { name: tool, arguments: pyJsonDumps(toolArgs) },
  };
  if (ex._toolHandler) {
    try {
      const results = await ex._toolHandler.executeToolsBatch(agent, [tc], context);
      const first = results[0];
      if (first !== undefined) {
        return pyStr(Object.hasOwn(first, "content") ? first.content : "No result");
      }
    } catch (e) {
      logger.warning("ReAct tool '%s' failed: %s", tool, e);
      return `Error executing '${tool}': ${pyStr(e)}`;
    }
  }
  return `Tool '${tool}' is not available`;
}

/**
 * A validated `outputSchema` value, or `[null, reason]`. First tries the content already produced.
 * For no-tool agents that content came from a schema-constrained call (the primary attempt), so
 * only {@link MAX_STRUCTURED_OUTPUT_RETRIES} formatting calls follow; tool agents' prose is not a
 * structured attempt, so they get the full `1 + MAX_STRUCTURED_OUTPUT_RETRIES`.
 */
export async function resolveStructuredOutput(
  ex: Executor,
  agent: BaseAgent,
  baseMessages: Dict[],
  content: string | null,
  context: RunContext,
): Promise<[unknown, string | null]> {
  const schema = agent.outputSchema;
  if (!isOutputSchema(schema)) throw new Error("resolveStructuredOutput needs agent.outputSchema");
  const [obj, err] = coerceAndValidate(content, schema);
  if (obj !== null) return [obj, null];

  const primaryAlreadySpent = agent.getToolsForLlm().length === 0;
  const formatCalls = 1 + MAX_STRUCTURED_OUTPUT_RETRIES - (primaryAlreadySpent ? 1 : 0);
  let prior = content;
  let lastErr: string | null = err;
  for (let i = 0; i < formatCalls; i++) {
    let fmtContent: string | null;
    try {
      fmtContent = await ex._structuredFormatCall(agent, baseMessages, prior, lastErr, context);
    } catch (e) {
      // The provider rejected the request, etc.
      logger.warning("structured-output formatting call failed for agent %s: %s", agent.name, e);
      lastErr = `formatting call failed: ${pyStr(e)}`;
      break;
    }
    const [value, valueErr] = coerceAndValidate(fmtContent, schema);
    if (value !== null) return [value, null];
    lastErr = valueErr;
    prior = fmtContent;
  }
  return [null, lastErr];
}

/** One dedicated, tool-free, schema-constrained call to format the answer. */
export async function structuredFormatCall(
  ex: Executor,
  agent: BaseAgent,
  baseMessages: Dict[],
  priorContent: string | null,
  error: string | null,
  context: RunContext,
): Promise<string | null> {
  const schema = agent.outputSchema;
  if (!isOutputSchema(schema)) throw new Error("structuredFormatCall needs agent.outputSchema");
  let instruction = schemaPrompt(schema);
  if (priorContent) {
    instruction += `\n\nConvert the following into that JSON object:\n${priorContent}`;
  }
  if (error) {
    instruction += `\n\nThe previous attempt was invalid (${error}). Return corrected JSON only.`;
  }
  const fmtMessages = [...baseMessages, { role: "user", content: instruction }];
  const config = enrichConfigForGateway(LLMConfig.fromAgentConfig(agent), context).withOverrides({
    responseFormat: toOpenaiResponseFormat(schema),
  });
  const resp = await ex.llmClient.chat(fmtMessages, {
    tools: null, // no tools: a pure formatting pass
    config,
    sessionId: context.sessionId,
    autoSession: false,
    priority: context.priority,
    stagePriority: stagePriority(agent),
  });
  return resp.content ?? null;
}
