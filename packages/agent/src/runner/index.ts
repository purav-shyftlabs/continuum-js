// Port of continuum/agent/runner.py: AgentRunner construction, run preparation, workflow dispatch,
// run(), fork(), saveTurn() and the workflow trace helpers (01-WP6); runStream() delegates to
// runner/stream.ts (01-WP7).
import {
  type IContainer,
  locateContainer,
  type PolicyStore,
  resetActivePolicy,
  setActivePolicy,
} from "@shyftlabs/continuum-core";
import { enterRunCompressor, exitRunCompressor } from "@shyftlabs/continuum-headroom";
import {
  forkTraceContext,
  isObservabilityDeferred,
  observabilityReady,
} from "@shyftlabs/continuum-observability";
import type { ToolContextState } from "@shyftlabs/continuum-tools";
import { checkpointEnabled, isTraceEnabled, TraceRecorder } from "@shyftlabs/continuum-trace";
import type { BaseAgent } from "../base.js";
import { RunnerConfig } from "../config.js";
import { MaxTurnsExceededError } from "../exceptions.js";
import { Executor, type ExecutorLLMClient } from "../execution/executor.js";
import { HandoffExecutor } from "../execution/handoff-executor.js";
import { MessageBuilder } from "../execution/message-builder.js";
import { RunFinalizer } from "../execution/run-finalizer.js";
import { bindTraceContext, RunLifecycle } from "../execution/run-lifecycle.js";
import { StreamExecutor, type StreamExecutorLLMClient } from "../execution/stream-executor.js";
import { ToolHandler } from "../execution/tool-handler.js";
import { HandoffManager } from "../handoff/manager.js";
import type { RunStateManager } from "../persistence/state.js";
import { ContextService } from "../services/context-service.js";
import { MemoryService, type MemoryServiceClient } from "../services/memory-service.js";
import { SessionService, type SessionServiceClient } from "../services/session-service.js";
import { ToolService, type ToolServiceExecutor } from "../services/tool-service.js";
import {
  extractLastUserText,
  type ModelTierLlmClient,
  runModelTierTurn,
} from "../smart-layer/runner-facade.js";
import {
  type ModelTierResult,
  parseProductTier,
  tierDispatchPriority,
} from "../smart-layer/types.js";
import { ResponseStatus } from "../types/enums.js";
import { type AgentEvent, AgentResponse } from "../types/response.js";
import type { PrepareRunResult, RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { CircuitBreaker } from "../utils/circuit-breaker.js";
import { type ForkOptions, forkRun } from "./fork.js";
import {
  type PreflightSessionClient,
  prepareRun,
  type RunInput,
  type RunnerToolExecutorHooks,
  type RunOptions,
  type RunScopeOptions,
} from "./prepare.js";
import { type RunStreamOptions, runStream } from "./stream.js";
import { resolveStructuredOutputStream } from "./stream-loop.js";
import {
  checkCircuit,
  isModelTierRouter,
  isWorkflowAgent,
  maxTurnsPartial,
  type RouterLike,
  wrapRunError,
} from "./support.js";
import { runWorkflowAgent } from "./workflow-dispatch.js";

export type { ForkOptions } from "./fork.js";
export type { RunInput, RunOptions, RunScopeOptions } from "./prepare.js";
export type { RunStreamOptions } from "./stream.js";

type Dict = Record<string, unknown>;

/** The LLM client a runner drives (an `LLMClient`). */
export type RunnerLLMClient = ExecutorLLMClient;
/** The session client a runner uses (a `SessionClient`). */
export type RunnerSessionClient = SessionServiceClient & Partial<PreflightSessionClient>;
/** The global tool executor a runner uses (a `ToolExecutor`). */
export type RunnerToolExecutor = ToolServiceExecutor & RunnerToolExecutorHooks;

/** Constructor options of {@link AgentRunner}; missing clients come from the global container. */
export interface AgentRunnerOptions {
  container?: IContainer | null;
  llmClient?: RunnerLLMClient | null;
  memoryClient?: MemoryServiceClient | null;
  sessionClient?: RunnerSessionClient | null;
  toolExecutor?: RunnerToolExecutor | null;
  tracingManager?: unknown;
  stateManager?: RunStateManager | null;
  config?: RunnerConfig | null;
  agentRegistry?: Record<string, BaseAgent> | null;
}

/** Options of {@link AgentRunner.saveTurn}. */
export interface SaveTurnOptions {
  /** Agent whose memory config governs fact extraction; without one memory storage is skipped. */
  agent?: BaseAgent | null;
}

/** Executes agents with full observability: `await new AgentRunner().run(agent, "Hello!")`. */
export class AgentRunner {
  /** @internal */ _container: IContainer | null;
  /** @internal */ _llmClient: RunnerLLMClient;
  /** @internal */ _memoryClient: MemoryServiceClient | null;
  /** @internal */ _sessionClient: RunnerSessionClient | null;
  /** @internal */ _toolExecutor: RunnerToolExecutor | null;
  /** @internal */ _tracingManager: unknown;
  /** @internal */ _stateManager: RunStateManager | null;
  /** @internal */ _config: RunnerConfig;
  /** @internal */ _agentRegistry: Record<string, BaseAgent>;
  /** @internal */ _circuitBreaker: CircuitBreaker;
  /** @internal */ _handoffManager: HandoffManager;
  /** @internal */ _contextService: ContextService;
  /** @internal */ _memoryService: MemoryService;
  /** @internal */ _sessionService: SessionService;
  /** @internal */ _toolService: ToolService;
  /** @internal */ _lifecycle: RunLifecycle;
  /** @internal */ _finalizer: RunFinalizer;
  /** @internal */ _handoffExecutor: HandoffExecutor;
  /** @internal */ _toolHandler: ToolHandler;
  /** @internal */ _executor: Executor;
  /** @internal */ _streamExecutor: StreamExecutor;
  /** @internal */ _messageBuilder: MessageBuilder;
  /** @internal Serialises artifact clearing between concurrent runs (Python asyncio.Lock). */
  _artifactLock: Promise<unknown> = Promise.resolve();

  constructor(options: AgentRunnerOptions = {}) {
    // Python always calls get_container(); here it is located only when a client is missing, so a
    // fully wired runner works without a registered runtime.
    this._container = options.container ?? null;
    const c = (): IContainer => {
      this._container ??= locateContainer();
      return this._container;
    };
    this._llmClient = options.llmClient || (c().llmClient as RunnerLLMClient);
    this._memoryClient =
      options.memoryClient || ((c().memoryClient as MemoryServiceClient | null) ?? null);
    this._sessionClient =
      options.sessionClient || ((c().sessionClient as RunnerSessionClient | null) ?? null);
    this._toolExecutor =
      options.toolExecutor || ((c().toolExecutor as RunnerToolExecutor | null) ?? null);
    this._tracingManager = options.tracingManager ?? null;
    this._stateManager = options.stateManager ?? null;
    this._config = options.config || new RunnerConfig();
    const registry = options.agentRegistry;
    // Python `agent_registry or {}`: an empty registry is replaced, not shared.
    this._agentRegistry = registry && Object.keys(registry).length > 0 ? registry : {};
    this._circuitBreaker = new CircuitBreaker({
      threshold: this._config.circuitBreakerThreshold,
      cooldown: this._config.circuitBreakerCooldown,
    });

    this._handoffManager = new HandoffManager({
      llmClient: this._llmClient as never,
      tracingManager: this._tracingManager,
    });
    this._contextService = new ContextService({
      stateManager: this._stateManager,
      config: this._config,
    });
    this._memoryService = new MemoryService({
      memoryClient: this._memoryClient,
      sessionClient: this._sessionClient,
    });
    this._sessionService = new SessionService({ sessionClient: this._sessionClient });
    this._toolService = new ToolService({ toolExecutor: this._toolExecutor, config: this._config });

    this._lifecycle = new RunLifecycle();
    this._finalizer = new RunFinalizer({
      sessionService: this._sessionService,
      contextService: this._contextService,
      lifecycle: this._lifecycle,
      toolExecutor: this._toolExecutor,
      sessionClient: this._sessionClient,
    });

    this._handoffExecutor = new HandoffExecutor({
      handoffManager: this._handoffManager,
      agentRegistry: this._agentRegistry,
    });
    this._toolHandler = new ToolHandler(this._toolService);
    this._executor = new Executor({
      llmClient: this._llmClient,
      toolHandler: this._toolHandler,
      handoffExecutor: this._handoffExecutor,
    });
    this._handoffExecutor.setExecutor(this._executor);
    for (const a of Object.values(this._agentRegistry)) this._handoffExecutor.registerAgent(a);

    this._streamExecutor = new StreamExecutor({
      llmClient: this._llmClient as unknown as StreamExecutorLLMClient,
    });
    this._messageBuilder = new MessageBuilder({
      memoryService: this._memoryService,
      sessionService: this._sessionService,
    });
  }

  /** Register an agent for handoffs. */
  registerAgent(agent: BaseAgent): void {
    this._agentRegistry[agent.name] = agent;
    this._handoffExecutor?.registerAgent(agent);
  }

  /** Get a registered agent by name. */
  getAgent(name: string): BaseAgent | null {
    return Object.hasOwn(this._agentRegistry, name) ? (this._agentRegistry[name] ?? null) : null;
  }

  /**
   * Save exactly one conversation turn (user query + final response) to the session: for
   * pipelines whose intermediate agents run without a session. The session must already exist
   * (created via `sessionClient.getOrCreateSession`); this never creates one.
   */
  async saveTurn(
    sessionId: string,
    userMessage: string,
    assistantMessage: string,
    options: SaveTurnOptions = {},
  ): Promise<void> {
    const sc = this._sessionClient;
    if (!sc?.isEnabled) return;
    const agent = options.agent ?? null;
    const mc = agent?.memoryConfig ?? null;
    for (const [role, content] of [
      ["user", userMessage],
      ["assistant", assistantMessage],
    ] as const) {
      await sc.addMessage(
        sessionId,
        { role, content },
        {
          agentId: agent ? agent.name : null,
          storeInMemory: Boolean(mc?.storeMemories),
          extractionPrompt: mc?.extractionPrompt ?? null,
          preStoreFilter: (mc?.preStoreFilter ?? null) as never,
          onStored: (mc?.onStored ?? null) as never,
        },
      );
    }
  }

  /** The LLM client. */
  get llmClient(): RunnerLLMClient {
    return this._llmClient;
  }

  /** The memory client, if any. */
  get memoryClient(): MemoryServiceClient | null {
    return this._memoryClient;
  }

  /** The session client, if any. */
  get sessionClient(): RunnerSessionClient | null {
    return this._sessionClient;
  }

  /** The run state manager. */
  get stateManager(): RunStateManager {
    return this._contextService.stateManager;
  }

  /** @internal Prepare for an agent run: the setup shared by run() and runStream(). */
  _prepareRun(
    agent: BaseAgent,
    input: RunInput,
    options: RunOptions = {},
  ): Promise<PrepareRunResult> {
    return prepareRun(
      {
        agentRegistry: this._agentRegistry,
        registerAgent: (a) => this.registerAgent(a),
        contextService: this._contextService,
        lifecycle: this._lifecycle,
        sessionService: this._sessionService,
        messageBuilder: this._messageBuilder,
        sessionClient: (this._sessionClient as PreflightSessionClient | null) ?? null,
        toolExecutor: this._toolExecutor,
        withArtifactLock: (fn) => this._withArtifactLock(fn),
      },
      agent,
      input,
      options,
    );
  }

  private _withArtifactLock<R>(fn: () => R): Promise<Awaited<R>> {
    const next = this._artifactLock.then(fn);
    this._artifactLock = next.catch(() => undefined);
    return next as Promise<Awaited<R>>;
  }

  /** @internal True for RouterAgent runs handled by the smart-layer model_tier path. */
  static _isModelTierRouter(agent: BaseAgent): boolean {
    return isModelTierRouter(agent);
  }

  /** @internal True when the agent carries its orchestration in `execute()` (see isWorkflowAgent). */
  static _isWorkflowAgent(agent: BaseAgent): boolean {
    return isWorkflowAgent(agent);
  }

  /**
   * @internal Dispatch a workflow agent to its `execute()` entry point after the same id
   * validation as prepare. Message building, history, memory and finalization happen inside the
   * workflow's nested `run()` calls; no circuit success/failure is recorded here.
   */
  _runWorkflowAgent(
    agent: BaseAgent,
    input: RunInput,
    options: RunScopeOptions,
  ): Promise<AgentResponse> {
    return runWorkflowAgent(this, agent, input, options);
  }

  /**
   * Run an agent to completion.
   *
   * With a `sessionId` the runner loads history and persists against an EXISTING session (create
   * it first and pass the same `userId`); omit it for a stateless run. `requireSession` overrides
   * the session guardrail (see {@link RunOptions}).
   */
  run(agent: BaseAgent, input: RunInput, options: RunOptions = {}): Promise<AgentResponse> {
    // TS-only: each run gets its own trace context, so a top-level run owns a fresh trace and
    // leaves nothing behind for the caller's next run (Python leaks it); a nested run still
    // inherits the parent trace.
    return forkTraceContext(() => this._runInContext(agent, input, options));
  }

  private async _runInContext(
    agent: BaseAgent,
    input: RunInput,
    options: RunOptions,
  ): Promise<AgentResponse> {
    // TS-only: settle a pending `langfuse` import before prepare, so its spans are traced too.
    if (isObservabilityDeferred()) await observabilityReady();
    // Workflow agents carry their orchestration in execute(); the plain loop would flatten them.
    if (AgentRunner._isWorkflowAgent(agent)) {
      const { requireSession: _ignored, ...scope } = options;
      return this._runWorkflowAgent(agent, input, scope);
    }

    const startTime = Date.now();
    const result = await this._prepareRun(agent, input, options);
    if (!result.success) return result.errorResponse as AgentResponse;
    const ctx = result.context as RunContext;
    const runState = result.runState as RunState;
    bindTraceContext(agent, ctx);
    const finish = (response: AgentResponse, messages: Dict[]): Promise<void> =>
      this._finalizer.finalize(
        agent,
        ctx,
        runState,
        response,
        result.userMessageIndex,
        result.toolContextState as ToolContextState | null,
        startTime,
        messages,
      );

    // PARITY(py-2.1.0): the circuit is checked after prepare, so the trace is already started.
    const open = checkCircuit(this._circuitBreaker, agent);
    if (open) return open;

    // Publish the run's policy so every llm call in the run is model-routing gated, and bind a
    // fresh Headroom compressor on the same boundary.
    const policyStore = (agent.policyStore ?? null) as PolicyStore;
    const policyToken = setActivePolicy(policyStore, agent.name, ctx);
    const hrToken = enterRunCompressor();
    try {
      const messages = [...runState.messages];

      if (AgentRunner._isModelTierRouter(agent)) {
        const userText = extractLastUserText(input as string | Dict[], messages);
        let mt: ModelTierResult;
        try {
          const llm = this._llmClient as unknown as ModelTierLlmClient;
          mt = await runModelTierTurn(agent as RouterLike, llm, { userText, ctx });
        } catch (e) {
          // PARITY(py-2.1.0): the outer handler below records the failure a second time.
          this._circuitBreaker.recordFailure();
          await this._finalizer.handleError(agent, ctx, runState, e, startTime);
          throw wrapRunError(e, agent, ctx);
        }
        const tier = parseProductTier(mt.routing.tier);
        if (tier) ctx.priority = tierDispatchPriority(tier);
        const response = new AgentResponse({
          content: mt.content,
          agentName: agent.name,
          status: ResponseStatus.SUCCESS,
          traceId: ctx.traceId,
          runArtifacts: { routing: mt.routing },
        });
        const outMessages = [...messages];
        if (mt.content) outMessages.push({ role: "assistant", content: mt.content });
        if (agent.onEnd) agent.onEnd(agent, { context: ctx, response });
        await finish(response, outMessages);
        this._circuitBreaker.recordSuccess();
        return response;
      }

      const response = await this._executor.executeLoop(agent, messages, ctx, runState);
      if (agent.onEnd) agent.onEnd(agent, { context: ctx, response });
      await finish(response, response.messages);
      this._circuitBreaker.recordSuccess();
      return response;
    } catch (e) {
      if (e instanceof MaxTurnsExceededError) {
        // Finalized (not handle_error), session not saved, circuit untouched.
        const partial = maxTurnsPartial(agent, e, runState, ctx);
        if (agent.onEnd) agent.onEnd(agent, { context: ctx, response: partial });
        await finish(partial, runState.messages);
        e.partialResponse = partial;
        throw e;
      }
      this._circuitBreaker.recordFailure();
      await this._finalizer.handleError(agent, ctx, runState, e, startTime);
      throw wrapRunError(e, agent, ctx);
    } finally {
      exitRunCompressor(hrToken);
      resetActivePolicy(policyToken);
    }
  }

  /**
   * Run an agent with streaming output: `for await (const event of runner.runStream(agent, "Hi"))`.
   * Session preconditions and `requireSession` are as for {@link AgentRunner.run}. Breaking out
   * early stops the run (no finalize); a run error arrives after its RUN_ERROR and RUN_END events.
   */
  runStream(
    agent: BaseAgent,
    input: RunInput,
    options: RunStreamOptions = {},
  ): AsyncGenerator<AgentEvent, void, undefined> {
    return runStream(this, agent, input, options);
  }

  /** @internal Streaming counterpart of the executor's structured-output resolution. */
  _resolveStructuredOutputStream(
    agent: BaseAgent,
    baseMessages: Dict[],
    content: string | null,
    ctx: RunContext,
  ): Promise<[unknown, string | null]> {
    return resolveStructuredOutputStream(this, agent, baseMessages, content, ctx);
  }

  /**
   * Re-run a past run from `fromStep` with an optional edit applied. Earlier steps are restored
   * from the persisted trace (not re-executed); the parent run is never mutated and the new run
   * records its lineage. Needs DECISION_TRACE_CHECKPOINT on the parent run. A Forkable root agent
   * (every workflow orchestrator) resumes through its own `resumeFrom`.
   */
  fork(runId: string, fromStep: string, options: ForkOptions = {}): Promise<AgentResponse> {
    const deps = {
      runner: this,
      agentRegistry: this._agentRegistry,
      registerAgent: (a: BaseAgent) => this.registerAgent(a),
      contextService: this._contextService,
      lifecycle: this._lifecycle,
      executor: this._executor,
      finalizer: this._finalizer,
    };
    // TS-only: like run(), the replay owns its own trace context.
    return forkTraceContext(() => forkRun(deps, runId, fromStep, options));
  }

  /**
   * Ensure a decision-trace recorder rooted at `rootAgent` exists on `context`. Returns true only
   * if this call created it (the caller then owns finalization via {@link persistDecisionTrace});
   * false when tracing is off or a recorder already exists.
   */
  ensureRecorder(context: RunContext, rootAgent: string, query = ""): boolean {
    if ((context.recorder ?? null) !== null) return false;
    if (!isTraceEnabled()) return false;
    context.recorder = new TraceRecorder(context.runId, rootAgent, query, {
      checkpoint: checkpointEnabled(),
    });
    return true;
  }

  /**
   * Build, persist and attach the decision trace for a workflow run (bypasses the
   * suppress-session-log guard). Only the recorder's creator should call this.
   */
  async persistDecisionTrace(context: RunContext, response: AgentResponse): Promise<void> {
    await this._finalizer.persistDecisionTrace(context, response);
  }
}
