// AgentRunner._prepare_run (continuum/agent/runner.py): the setup shared by run() and runStream().
import {
  getLogger,
  InvalidIdentifierError,
  logId,
  type PolicyStore,
  pyRepr,
  pySlice,
  pyStr,
  useActivePolicy,
  validateConversationId,
  validateUserId,
} from "@shyftlabs/continuum-core";
import {
  SessionError,
  type SessionMetadata,
  SessionNotCreatedError,
} from "@shyftlabs/continuum-session";
import type { ToolContextState, ToolExecutor } from "@shyftlabs/continuum-tools";
import { checkpointEnabled, isTraceEnabled, TraceRecorder } from "@shyftlabs/continuum-trace";
import type { BaseAgent } from "../base.js";
import { AgentConfigurationError } from "../exceptions.js";
import type { MessageBuilder } from "../execution/message-builder.js";
import type { RunLifecycle } from "../execution/run-lifecycle.js";
import type { ContextService } from "../services/context-service.js";
import type { SessionService } from "../services/session-service.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import { PrepareRunResult, type RunContext } from "../types/run-context.js";
import { createRunContext } from "../utils/context-utils.js";
import { messageToDict, runInputText } from "../utils/message-utils.js";
import { validateInput } from "../utils/validation-utils.js";
import type { ResumeSeed } from "./resume.js";

// Python logs these from the runner module, so they share its logger name.
const logger = getLogger("continuum.agent.runner");

type Dict = Record<string, unknown>;

/**
 * Run input: a string, a list of chat messages, or (TS-only) a list of content parts, which runs as
 * one user message holding them.
 */
export type RunInput = string | Dict[] | readonly unknown[];

/** Identity and scope options shared by `run`, `runStream` and the workflow dispatch. */
export interface RunScopeOptions {
  sessionId?: string | null;
  conversationId?: string | null;
  userId?: string | null;
  /** A caller-built context; its user and conversation ids are validated in place. */
  context?: RunContext | null;
  maxTurns?: number | null;
  traceId?: string | null;
  metadata?: Dict | null;
  tags?: string[] | null;
}

/** Options of `AgentRunner.run` (Python keyword-only arguments). */
export interface RunOptions extends RunScopeOptions {
  /**
   * Session guardrail override: true raises SessionNotCreatedError when `sessionId` names a
   * session that does not exist, false warns, null/undefined uses `SessionConfig.strict_sessions`.
   */
  requireSession?: boolean | null;
}

/** The session client surface the preflight reads. */
export interface PreflightSessionClient {
  getSessionMetadata(sessionId: string): Promise<SessionMetadata | null>;
  persistenceDegraded?: boolean;
  config?: { strict_sessions?: boolean } | null;
}

/** Tool executor members the runner touches when present (Python `hasattr`). */
export interface RunnerToolExecutorHooks {
  contextState?: ToolContextState | null;
  clearRunArtifacts?: (runId?: string | null) => void;
}

/** What `_prepare_run` needs from the runner. */
export interface PrepareDeps {
  agentRegistry: Record<string, BaseAgent>;
  registerAgent(agent: BaseAgent): void;
  contextService: ContextService;
  lifecycle: RunLifecycle;
  sessionService: SessionService;
  messageBuilder: MessageBuilder;
  sessionClient: PreflightSessionClient | null;
  toolExecutor: RunnerToolExecutorHooks | null;
  /** Serialises artifact clearing between concurrent runs (Python `asyncio.Lock`). */
  withArtifactLock<R>(fn: () => R): Promise<Awaited<R>>;
}

/**
 * Validate the scope ids at the SDK boundary: build a context, or validate a caller-supplied one in
 * place (a hand-built RunContext must not smuggle raw ids past the check).
 */
export function scopedContext(agent: BaseAgent, o: RunScopeOptions): RunContext {
  let context = o.context ?? null;
  if (context === null) {
    context = createRunContext({
      sessionId: o.sessionId ?? null,
      conversationId: validateConversationId(o.conversationId ?? null),
      userId: validateUserId(o.userId ?? null),
      traceId: o.traceId ?? null,
      maxTurns: o.maxTurns || agent.config.maxTurns,
      metadata: o.metadata || {},
      tags: o.tags || [],
    });
  } else {
    context.userId = validateUserId(context.userId);
    context.conversationId = validateConversationId(context.conversationId);
  }
  return context;
}

const MCP_WITHOUT_EXECUTOR = (name: string): string =>
  `Agent '${name}' has mcp_servers set but no tool_executor. ` +
  "mcp_servers alone does nothing — you must also build a ToolExecutor " +
  "and pass it via tool_executor=. Example:\n" +
  "  executor = ToolExecutor(tool_registry={server: None})\n" +
  "  await executor.initialize()\n" +
  "  agent = BaseAgent(..., tool_executor=executor, tools=executor.get_tool_definitions())";

/**
 * Prepare for an agent run: the setup shared by run() and runStream(). A `seed` (TS-only, from
 * `AgentRunner.resume`) supplies the paused run's messages instead of building them from `input`.
 */
export async function prepareRun(
  deps: PrepareDeps,
  agent: BaseAgent,
  input: RunInput,
  o: RunOptions = {},
  seed: ResumeSeed | null = null,
): Promise<PrepareRunResult> {
  if (agent.mcpServers.length > 0 && !agent.toolExecutor) {
    throw new AgentConfigurationError(MCP_WITHOUT_EXECUTOR(agent.name), {
      agentName: agent.name,
      configKey: "mcp_servers",
    });
  }
  if (!Object.hasOwn(deps.agentRegistry, agent.name)) deps.registerAgent(agent);

  let context: RunContext;
  try {
    context = scopedContext(agent, o);
  } catch (e) {
    if (!(e instanceof InvalidIdentifierError)) throw e;
    const message = pyStr(e);
    return new PrepareRunResult({
      success: false,
      errorResponse: new AgentResponse({
        content: message,
        agentName: agent.name,
        status: ResponseStatus.ERROR,
        error: message,
      }),
    });
  }

  // A run with no session_id neither loads history nor persists anything; passing user_id or
  // conversation_id without one is a valid stateless pattern, so this is only a DEBUG note.
  if (context.sessionId === null && (context.userId || context.conversationId)) {
    logger.debug(
      "Stateless run: session_id is None, so no history is loaded and " +
        "nothing is persisted. If you intended to persist this turn, create " +
        "the session first and pass the id returned by " +
        "get_or_create_session() into run().",
    );
  }

  if (seed === null && agent.inputSchema !== null && agent.inputSchema !== undefined) {
    // The detailed validation response is discarded: callers get one generic message.
    if ((await validateInput(agent, input as string | readonly unknown[], context)) !== null) {
      return new PrepareRunResult({
        success: false,
        errorResponse: new AgentResponse({
          content: "Input validation failed",
          agentName: agent.name,
          status: ResponseStatus.ERROR,
          error: "Input validation failed",
        }),
      });
    }
  }

  // One decision-trace recorder per run; handoffs and workflow branches reuse it.
  if ((context.recorder ?? null) === null && isTraceEnabled()) {
    const query = runInputText(input);
    const recorder = new TraceRecorder(context.runId, agent.name, query, {
      checkpoint: checkpointEnabled(),
    });
    if (seed) recorder.trace.parentRunId = seed.parentRunId;
    context.recorder = recorder;
  }

  const runState = await deps.contextService.createRunState(agent, context);
  const inputPreview = typeof input === "string" ? input : pySlice(runInputText(input), 0, 500);
  runState.ownsTrace = await deps.lifecycle.startTrace(agent, context, runState, inputPreview);

  let toolContextState: ToolContextState | null = null;
  const sc = deps.sessionClient;
  if (context.sessionId && sc) {
    const metadata = await sessionPreflight(sc, context, o.requireSession ?? null);
    toolContextState = await deps.sessionService.loadToolContextState(
      context.sessionId,
      context.traceId,
      metadata,
    );
    if (!toolContextState.isEmpty()) {
      for (const namespace of toolContextState.getAllNamespaces()) {
        const mcpSessionId = toolContextState.get(namespace, "session_id");
        if (mcpSessionId) {
          logger.info(
            "Loaded MCP session_id from tool context: %s (namespace=%s)",
            logId(mcpSessionId as string),
            namespace,
          );
          break;
        }
      }
    }
    const agentExecutor = agent.toolExecutor as RunnerToolExecutorHooks | null;
    if (agentExecutor && "contextState" in agentExecutor) {
      agentExecutor.contextState = toolContextState;
    }
    if (deps.toolExecutor && "contextState" in deps.toolExecutor) {
      deps.toolExecutor.contextState = toolContextState;
    }
  }

  await deps.withArtifactLock(() => {
    const agentExecutor = agent.toolExecutor as RunnerToolExecutorHooks | null;
    if (typeof agentExecutor?.clearRunArtifacts === "function") {
      agentExecutor.clearRunArtifacts(context.runId);
    }
    if (typeof deps.toolExecutor?.clearRunArtifacts === "function") {
      deps.toolExecutor.clearRunArtifacts(context.runId);
    }
  });

  if (agent.onStart) agent.onStart(agent, { context, input });

  // Message preparation can compress context with its own llm call; publish the policy around it so
  // that call is model-routing gated too.
  const [messages, userMessageIndex] = seed
    ? [seed.messages, seed.userMessageIndex]
    : await useActivePolicy((agent.policyStore ?? null) as PolicyStore, agent.name, context, () =>
        deps.messageBuilder.prepareMessages(
          agent,
          input as string | Dict[],
          context,
          toolContextState,
          (agent.toolExecutor ?? deps.toolExecutor ?? null) as ToolExecutor | null,
        ),
      );
  runState.messages = messages.map((m) => messageToDict(m) as Dict);

  return new PrepareRunResult({
    success: true,
    context,
    runState,
    userMessageIndex,
    toolContextState,
  });
}

/**
 * The session guardrail: the runner never creates sessions, so a session_id naming a missing
 * session warns (or raises in strict mode). Returns the prefetched metadata.
 */
async function sessionPreflight(
  sc: PreflightSessionClient,
  context: RunContext,
  requireSession: boolean | null,
): Promise<SessionMetadata | null> {
  const sessionId = context.sessionId as string;
  let metadata: SessionMetadata | null;
  try {
    metadata = await sc.getSessionMetadata(sessionId);
  } catch (e) {
    if (!(e instanceof SessionError)) throw e;
    // A store failure (e.g. Redis down), not a "forgot to create" case.
    logger.debug("Session preflight skipped (store error): %s", e);
    return null;
  }
  if (metadata === null && sc.persistenceDegraded) {
    logger.debug(
      "Session preflight inconclusive: persistence degraded, cannot confirm session %r exists.",
      logId(sessionId),
    );
  } else if (metadata === null) {
    const strict = requireSession ?? Boolean(sc.config?.strict_sessions);
    const msg =
      `session_id=${pyRepr(sessionId)} was passed to run() but no such ` +
      "session exists in the session store. The runner does not create " +
      "sessions — history and long-term memory for this run will NOT be " +
      "persisted. Create it first and pass the returned id:\n" +
      "    sid = await runner.session_client.get_or_create_session(" +
      "user_id=..., conversation_id=...)\n" +
      "    await runner.run(agent, msg, session_id=sid, user_id=...)";
    if (strict) throw new SessionNotCreatedError(msg, { sessionId });
    logger.warning(msg);
  } else if (metadata.userId && context.userId && metadata.userId !== context.userId) {
    logger.warning(
      "user_id mismatch: session %r was created with user_id=%r but run() received user_id=%r. Long-term memory is WRITTEN under the session's user_id but SEARCHED under run()'s — stored facts won't be found. Pass the same user_id to run() as the session was created with.",
      logId(sessionId),
      logId(metadata.userId),
      logId(context.userId),
    );
  }
  return metadata;
}
