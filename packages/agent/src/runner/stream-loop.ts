// Port of continuum/agent/runner.py run_stream (01-WP7): the streaming turn loop (LLM stream,
// NEED_TOOL retry, scanners, decision steps, sequential tools, streaming handoffs) and
// _resolve_structured_output_stream. Event order and payloads are a wire contract (spec 01 §3.7).
import {
  getLogger,
  isPlainObject,
  logContent,
  logOpts,
  pyDeepEqual,
  pyJsonLoads,
  pySlice,
  pyStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { getHeadroomCompressor, RETRIEVE_TOOL_NAME } from "@shyftlabs/continuum-headroom";
import {
  type ChatStreamOptions,
  coerceAndValidate,
  isOutputSchema,
  LLMConfig,
  looksLikeJson,
  schemaPrompt,
  toOpenaiResponseFormat,
} from "@shyftlabs/continuum-llm";
import type { ToolContextState } from "@shyftlabs/continuum-tools";
import { toolName } from "@shyftlabs/continuum-tools/attention";
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import type { BaseAgent } from "../base.js";
import { StructuredOutputError } from "../exceptions.js";
import {
  enrichConfigForGateway,
  MAX_STRUCTURED_OUTPUT_RETRIES,
  neededToolName,
} from "../execution/executor-helpers.js";
import { pyTruthy } from "../execution/format.js";
import {
  captureSnapshot,
  latestStepPayload,
  recordLlmTurn,
  recordToolSteps,
} from "../execution/trace-capture.js";
import { EventType, ResponseStatus } from "../types/enums.js";
import type { HandoffResult } from "../types/handoff.js";
import { AgentResponse } from "../types/response.js";
import type { PrepareRunResult, RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { tcArgs, tcId, tcName, tcToDict } from "../utils/tool-call.js";
import { applyOutputScanners, lastUserPrompt } from "../utils/validation-utils.js";
import type { AgentRunner } from "./index.js";
import { StreamClosed } from "./stream-channel.js";
import { maybePause, pauseOnChild, pausing, skippedHandoff } from "./stream-pause.js";

const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

/** One streamed chunk as the runner reads it (an llm `StreamChunk`). */
export interface StreamChunkLike {
  content?: string | null;
  tool_calls?: unknown[] | null;
  model?: string | null;
}

/** The LLM client surface runStream calls (an `LLMClient`). */
export interface StreamLLMClient {
  chatStream(messages: Dict[], options?: ChatStreamOptions): AsyncIterable<StreamChunkLike>;
}

/** Mutable state of one streaming run, shared by the run_stream pieces. */
export interface StreamRun {
  runner: AgentRunner;
  agent: BaseAgent;
  ctx: RunContext;
  runState: RunState;
  result: PrepareRunResult;
  startTime: number;
  /** The `sessionId` PARAM (not the context's): used for `traceMetadata`. */
  sessionId: string | null;
  scannersActive: boolean;
  messages: Dict[];
  turn: number;
  content: string;
  /** Emit one event of this run (agent name, run id and trace id filled in). */
  ev(type: EventType, data?: Dict): Promise<void>;
}

/** Emit a DECISION_STEP for the recorder's latest step, if any. */
async function emitStep(s: StreamRun): Promise<void> {
  const ds = latestStepPayload(s.ctx.recorder);
  if (ds !== null) await s.ev(EventType.DECISION_STEP, ds);
}

/** `on_end` hook, then the shared finalizer, with the run's messages. */
export async function finishStream(s: StreamRun, response: AgentResponse): Promise<void> {
  const { agent, ctx } = s;
  if (agent.onEnd) agent.onEnd(agent, { context: ctx, response });
  await s.runner._finalizer.finalize(
    agent,
    ctx,
    s.runState,
    response,
    s.result.userMessageIndex,
    s.result.toolContextState as ToolContextState | null,
    s.startTime,
    s.messages,
  );
}

/** Stream one LLM call: CONTENT_DELTA per chunk, returning `[content, toolCalls]`. */
async function streamCall(
  s: StreamRun,
  llmMessages: Dict[],
  tools: Dict[] | null,
  config: LLMConfig,
  filterNeedTool: boolean,
): Promise<[string, unknown[]]> {
  const parts: string[] = [];
  let toolCalls: unknown[] = [];
  let lastSeenModel: string | null = null;
  const llm = s.runner.llmClient as unknown as StreamLLMClient;
  for await (const chunk of llm.chatStream(llmMessages, {
    tools,
    config,
    traceMetadata: s.sessionId ? { session_id: s.sessionId } : null,
  })) {
    if (chunk.model) lastSeenModel = chunk.model;
    if (chunk.content) {
      parts.push(chunk.content);
      const hidden = filterNeedTool && chunk.content.includes("NEED_TOOL:");
      if (!hidden && !s.scannersActive) {
        await s.ev(EventType.CONTENT_DELTA, { content: chunk.content });
      }
    }
    if (chunk.tool_calls && chunk.tool_calls.length > 0) toolCalls = chunk.tool_calls;
  }
  if (lastSeenModel && settings.smartGatewayUrl) {
    logger.info("🎯 Gateway selected model: %s", lastSeenModel);
  }
  return [parts.join(""), toolCalls];
}

/** One streamed turn's LLM call(s): structured-output constraint, JSON warning, NEED_TOOL retry. */
async function turnCall(s: StreamRun, llmMessages: Dict[]): Promise<[string, unknown[], Dict[]]> {
  const { agent, ctx } = s;
  const meta = ctx.metadata;
  // Filtered tools set by the message builder via apply_tool_attention.
  const filtered = meta ? meta._filtered_tools : null;
  const tools = (pyTruthy(filtered) ? filtered : agent.getToolsForLlm()) as Dict[];
  const freshConfig = (): LLMConfig =>
    enrichConfigForGateway(LLMConfig.fromAgentConfig(agent), ctx);

  // Structured output constrains the call only for no-tool agents; tool agents get a blocking
  // formatting call after the loop.
  let config = freshConfig();
  const schema = agent.outputSchema;
  if (isOutputSchema(schema) && agent.getToolsForLlm().length === 0) {
    config = config.withOverrides({ responseFormat: toOpenaiResponseFormat(schema) });
    llmMessages = [...llmMessages, { role: "system", content: schemaPrompt(schema) }];
  }
  let [content, toolCalls] = await streamCall(
    s,
    llmMessages,
    tools.length > 0 ? tools : null,
    config,
    true,
  );

  const cfg = freshConfig();
  // Fenced/prose-wrapped JSON is recovered downstream; warn only about what cannot be parsed.
  if (content && (cfg.jsonMode || pyTruthy(cfg.responseFormat)) && !looksLikeJson(content)) {
    logger.warning(
      "Streamed response is not JSON despite json_mode being set",
      logOpts({ extra: { model: cfg.model, preview: logContent(pyStrip(content)) } }),
    );
  }

  // NEED_TOOL fallback: the LLM signals a missing tool; expand the tool set and retry once.
  if (content?.includes("NEED_TOOL:") && toolCalls.length === 0) {
    const needed = neededToolName(content);
    const extra = agent.getToolsForLlm().filter((t) => toolName(t) === needed);
    if (extra.length > 0) {
      logger.info("tool-attention fallback: adding %s and retrying", needed);
      const expanded = [...tools, ...extra.filter((t) => !tools.some((x) => pyDeepEqual(x, t)))];
      if (meta != null) {
        const promoted = (meta.promoted_tools ?? new Set<string>()) as Iterable<string>;
        meta.promoted_tools = new Set([...promoted, needed]);
        meta._filtered_tools = expanded;
      }
      [content, toolCalls] = await streamCall(s, llmMessages, expanded, freshConfig(), false);
    }
  }
  return [content, toolCalls, llmMessages];
}

/** The streaming turn loop; returns false when a failed handoff or a pause already ended the stream. */
export async function streamLoop(s: StreamRun): Promise<boolean> {
  const { agent, ctx } = s;
  const messages = s.messages;
  while (s.turn < ctx.maxTurns) {
    s.turn += 1;
    // Phase 1: the tool catalogue goes after the leading system messages (ephemeral).
    const phase1 = ctx.metadata ? ctx.metadata.tool_summary_message : null;
    let llmMessages = messages;
    if (pyTruthy(phase1)) {
      let at = 0;
      for (const [i, m] of messages.entries()) {
        if (m.role !== "system") break;
        at = i + 1;
      }
      llmMessages = [...messages.slice(0, at), phase1 as Dict, ...messages.slice(at)];
    }

    let toolCalls: unknown[];
    [s.content, toolCalls, llmMessages] = await turnCall(s, llmMessages);

    // Deltas were suppressed under scanners, so this is the client's first sight of the content.
    if (s.content && s.scannersActive) {
      s.content = applyOutputScanners(agent, lastUserPrompt(messages), s.content);
    }
    if (s.content) await s.ev(EventType.CONTENT_COMPLETE, { content: s.content });

    // Decision trace: checkpoint the messages sent this turn (the fork resume point) and record
    // the turn's LLM decision BEFORE the assistant message is appended.
    const agentStack = s.runState.getAgentStackSnapshot();
    const llmStepId = recordLlmTurn(ctx.recorder, agent.name, s.turn, {
      content: s.content,
      hasToolCalls: toolCalls.length > 0,
      usage: null,
      snapshot: captureSnapshot(ctx.recorder, llmMessages),
      agentStack,
      dataLabels: ctx.dataLabels,
    });
    await emitStep(s);

    if (toolCalls.length === 0) break;
    // Pre-taint from the DECLARED labels of every tool in the turn before any is gated, so a
    // producer + exfil pair gates the same in any order (exact names only, as Python).
    const declared = agent.config?.toolDataLabels;
    if (declared) {
      for (const tc of toolCalls) {
        const name = tcName(tc);
        const labels = Object.hasOwn(declared, name) ? declared[name] : null;
        if (labels && labels.size > 0) ctx.taint(...labels);
      }
    }
    messages.push({
      role: "assistant",
      content: s.content || null,
      tool_calls: toolCalls.map((tc) => tcToDict(tc)),
    });
    for (const tc of toolCalls) {
      const [isHandoff, target] = agent.isHandoffToolCall(tcName(tc));
      if (isHandoff && target && pausing(s)) {
        messages.push(skippedHandoff(tc, target));
        continue;
      }
      const next = await streamToolCall(s, tc, toolCalls.length, llmStepId, agentStack);
      if (next === "stop") return false;
      if (next === "break") break;
    }
    if (await maybePause(s, toolCalls)) return false;
  }
  return true;
}

/** One tool call of a streamed turn: Headroom retrieve, handoff, or a regular tool. */
async function streamToolCall(
  s: StreamRun,
  tc: unknown,
  callCount: number,
  llmStepId: string | null,
  agentStack: string[],
): Promise<"next" | "break" | "stop"> {
  const { agent, ctx, runner, messages } = s;
  const name = tcName(tc);
  const toolCallId = tcId(tc);

  // Headroom CCR retrieve is internal plumbing: no TOOL_CALL_* events, steps or ToolService.
  if (name === RETRIEVE_TOOL_NAME) {
    let args: Dict = {};
    try {
      const raw: unknown = tcArgs(tc);
      const parsed: unknown = typeof raw === "string" ? pyJsonLoads(raw) : (raw ?? {});
      if (isPlainObject(parsed)) args = parsed;
    } catch {
      args = {};
    }
    const content = await getHeadroomCompressor().resolveRetrieve(
      pyStr(args.hash ?? ""),
      (args.query ?? null) as string | null,
    );
    messages.push({ role: "tool", tool_call_id: toolCallId, content });
    // A turn that only retrieves is exempt from the max_turns budget.
    if (callCount === 1) s.turn -= 1;
    return "next";
  }

  const [isHandoff, target] = agent.isHandoffToolCall(name);
  if (isHandoff && target) return streamHandoff(s, tc, target, llmStepId, agentStack);

  await s.ev(EventType.TOOL_CALL_START, { tool_name: name });
  try {
    const [toolResult] = await runner._toolService.executeToolCall(agent, tc as never, ctx);
    messages.push(toolResult);
    if (ctx.recorder != null) {
      recordToolSteps(ctx.recorder, agent.name, s.turn, [tc], [toolResult], llmStepId, agentStack);
      await emitStep(s);
    }
    const result = Object.hasOwn(toolResult, "content") ? toolResult.content : "";
    await s.ev(EventType.TOOL_CALL_END, {
      tool_name: name,
      result: pySlice(result as string, 0, 500),
    });
  } catch (e) {
    if (e instanceof StreamClosed) throw e;
    await s.ev(EventType.TOOL_CALL_ERROR, { tool_name: name, error: pyStr(e) });
    messages.push({
      role: "tool",
      tool_call_id: toolCallId,
      content: `Error executing tool: ${pyStr(e)}`,
    });
  }
  return "next";
}

/**
 * A streaming handoff. Unlike run(), a successful handoff always continues the parent loop (the
 * parent LLM runs again whatever return_to_parent says, nothing is popped); a failure ends the
 * stream with RUN_END and no AGENT_END or finalize.
 */
async function streamHandoff(
  s: StreamRun,
  tc: unknown,
  target: string,
  llmStepId: string | null,
  agentStack: string[],
): Promise<"break" | "stop"> {
  const { agent, ctx, messages } = s;
  await s.ev(EventType.HANDOFF_START, { target });
  if (ctx.recorder != null) {
    const hc = agent.getHandoff(target);
    (ctx.recorder as TraceRecorder).recordHandoff(agent.name, target, s.turn, "", {
      parentId: llmStepId,
      agentStack,
      returnToParent: Boolean(hc?.returnToParent),
    });
    await emitStep(s);
  }
  const hx = s.runner._handoffExecutor as AgentRunner["_handoffExecutor"] | null;
  if (!hx) return failHandoff(s, target, "HandoffExecutor not available in streaming mode");
  const result = await hx.executeHandoff(agent, target, tc, messages, ctx, s.runState);
  return settleStreamHandoff(s, tc, target, result);
}

async function failHandoff(s: StreamRun, target: string, error: unknown): Promise<"stop"> {
  await s.ev(EventType.HANDOFF_END, { target, success: false, error });
  await s.ev(EventType.RUN_END, { content: "", turn_count: s.turn });
  return "stop";
}

/** A streamed handoff's result: the content goes back as a tool result; a paused target pauses the run. */
export async function settleStreamHandoff(
  s: StreamRun,
  tc: unknown,
  target: string,
  result: HandoffResult,
): Promise<"break" | "stop"> {
  const { messages } = s;
  if (!result.success) return failHandoff(s, target, result.error);
  if (result.response?.interrupted) {
    await pauseOnChild(s, tc, target, result.response);
    return "stop";
  }
  let content = result.response ? result.response.content : "";
  if (content && s.scannersActive) {
    content = applyOutputScanners(s.agent, lastUserPrompt(messages), content);
  }
  messages.push({ role: "tool", tool_call_id: tcId(tc), content: content || "" });
  await s.ev(EventType.HANDOFF_END, { target, success: true });
  if (content) {
    await s.ev(EventType.HANDOFF_RETURN, { target, content });
    await s.ev(EventType.CONTENT_COMPLETE, { content });
    s.content = content;
  }
  return "break";
}

/** Structured output after the loop, then the response, finalize, AGENT_END and RUN_END. */
export async function finishLoop(s: StreamRun): Promise<void> {
  const { agent, ctx } = s;
  let structuredOutput: unknown = null;
  let structuredOutputError: string | null = null;
  const schema = agent.outputSchema;
  if (isOutputSchema(schema)) {
    [structuredOutput, structuredOutputError] = await s.runner._resolveStructuredOutputStream(
      agent,
      s.messages,
      s.content,
      ctx,
    );
    if (structuredOutput === null && agent.outputSchemaStrict) {
      throw new StructuredOutputError({
        schemaName: schema.name,
        reason: structuredOutputError || "no valid structured output",
        agentName: agent.name,
        runId: ctx.runId,
        traceId: ctx.traceId,
      });
    }
    if (structuredOutput === null) {
      // A validation error quotes the value that failed, i.e. the model's own answer.
      logger.warning(
        "⚠️ structured_output unavailable for agent %s: %s",
        agent.name,
        logContent(structuredOutputError),
      );
    }
  }
  // Streamed responses carry an EMPTY TokenUsage: not for billing/metering.
  const response = new AgentResponse({
    content: s.content,
    structuredOutput,
    structuredOutputError,
    runId: ctx.runId,
    agentName: agent.name,
    status: ResponseStatus.SUCCESS,
    traceId: ctx.traceId,
  });
  // The final assistant message is saved to the session with the rest.
  if (s.content) s.messages.push({ role: "assistant", content: s.content });
  await finishStream(s, response);
  await s.ev(EventType.AGENT_END, { turn_count: s.turn });
  await s.ev(EventType.RUN_END, {
    content: s.content,
    turn_count: s.turn,
    structured_output: structuredOutput ? structuredOutput : null,
    structured_output_error: structuredOutputError,
  });
}

/**
 * Streaming counterpart of the executor's structured-output resolution: the streamed content
 * first, then blocking (non-streaming) formatting calls, sent WITHOUT priority/stagePriority.
 * No-tool agents already spent the primary attempt on the constrained stream.
 */
export async function resolveStructuredOutputStream(
  runner: AgentRunner,
  agent: BaseAgent,
  baseMessages: Dict[],
  content: string | null,
  ctx: RunContext,
): Promise<[unknown, string | null]> {
  const schema = agent.outputSchema;
  if (!isOutputSchema(schema)) throw new Error("assertion: agent.outputSchema is not set");
  const [obj, err] = coerceAndValidate(content, schema);
  if (obj !== null) return [obj, null];

  const primaryAlreadySpent = agent.getToolsForLlm().length === 0;
  const formatCalls = 1 + MAX_STRUCTURED_OUTPUT_RETRIES - (primaryAlreadySpent ? 1 : 0);
  let prior = content;
  let lastErr: string | null = err;
  for (let i = 0; i < formatCalls; i++) {
    let instruction = schemaPrompt(schema);
    if (prior) instruction += `\n\nConvert the following into that JSON object:\n${prior}`;
    if (lastErr) {
      instruction += `\n\nThe previous attempt was invalid (${lastErr}). Return corrected JSON only.`;
    }
    const config = enrichConfigForGateway(LLMConfig.fromAgentConfig(agent), ctx).withOverrides({
      responseFormat: toOpenaiResponseFormat(schema),
    });
    let respContent: string | null;
    try {
      const resp = await runner.llmClient.chat(
        [...baseMessages, { role: "user", content: instruction }],
        {
          tools: null,
          config,
          sessionId: ctx.sessionId,
          autoSession: false,
        },
      );
      respContent = resp.content ?? null;
    } catch (e) {
      logger.warning("structured-output formatting call failed for agent %s: %s", agent.name, e);
      lastErr = `formatting call failed: ${pyStr(e)}`;
      break;
    }
    const [value, valueErr] = coerceAndValidate(respContent, schema);
    if (value !== null) return [value, null];
    lastErr = valueErr;
    prior = respContent;
  }
  return [null, lastErr];
}
