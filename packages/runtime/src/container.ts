// Port of continuum/core/container.py: the dependency injection container for all SDK clients.
//
// Python's lazy in-function imports are static here (runtime is the top of the package graph). Leaf
// packages reach the global container through core's locator, registered at the bottom of this file.
import {
  allConnectors,
  type BaseConnector,
  registerDefaultConnectors,
} from "@shyftlabs/continuum-connectors";
import {
  BackgroundTaskRegistry,
  getLogger,
  type ILLMClient,
  type IMemoryClient,
  type ISessionClient,
  type ISystemOneClassifier,
  type OrchestratorLogger,
  setContainerLocator,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMClient, type LLMClientOptions } from "@shyftlabs/continuum-llm";
import {
  MemoryClient,
  MemoryConfig,
  type MemoryConfigInit,
  resetGlobalMemory,
} from "@shyftlabs/continuum-memory";
import {
  getProvider,
  initializeObservability,
  isObservabilityDeferred,
  ObservabilityConfig,
  type ObservabilityConfigInput,
  type TracingManager,
  tracingManagerFactory,
} from "@shyftlabs/continuum-observability";
import {
  type BaseSessionProvider,
  resetGlobalSession,
  SessionClient,
  SessionConfig,
  type SessionConfigInit,
} from "@shyftlabs/continuum-session";
import { resolveClassifier } from "@shyftlabs/continuum-system-one";
import type { ToolExecutor } from "@shyftlabs/continuum-tools";
import { shutdownContainer } from "./container-shutdown.js";

const logger: OrchestratorLogger = getLogger("continuum.core.container");

/** Constructor fields of `ContainerConfig`. */
export interface ContainerConfigInit {
  autoInitialize?: boolean;
  enableMemory?: boolean;
  enableSession?: boolean;
  enableLangfuse?: boolean;
  llmConfig?: LLMClientOptions | null;
  memoryConfig?: MemoryConfigInit | null;
  sessionConfig?: SessionConfigInit | null;
  langfuseConfig?: ObservabilityConfigInput | null;
}

/** Configuration for the dependency container. */
export class ContainerConfig {
  /** Auto-initialize clients on first access. */
  autoInitialize: boolean;
  enableMemory: boolean;
  enableSession: boolean;
  enableLangfuse: boolean;
  /** Custom client configurations (optional). */
  llmConfig: LLMClientOptions | null;
  memoryConfig: MemoryConfigInit | null;
  sessionConfig: SessionConfigInit | null;
  langfuseConfig: ObservabilityConfigInput | null;

  constructor(init: ContainerConfigInit = {}) {
    this.autoInitialize = init.autoInitialize ?? true;
    this.enableMemory = init.enableMemory ?? settings.memoryEnabled;
    this.enableSession = init.enableSession ?? settings.sessionEnabled;
    this.enableLangfuse = init.enableLangfuse ?? settings.langfuseEnabled;
    this.llmConfig = init.llmConfig ?? null;
    this.memoryConfig = init.memoryConfig ?? null;
    this.sessionConfig = init.sessionConfig ?? null;
    this.langfuseConfig = init.langfuseConfig ?? null;
  }
}

/**
 * Dependency injection container for all SDK clients: lazy initialization, easy replacement for
 * testing, centralized configuration.
 *
 * @example
 * const container = getContainer();
 * const llm = container.llmClient;
 * container.setLlmClient(mockLlmClient); // for tests
 */
export class Container {
  _config: ContainerConfig;
  _llmClient: LLMClient | null = null;
  _memoryClient: MemoryClient | null = null;
  _sessionClient: SessionClient | null = null;
  _langfuseClient: unknown = null;
  _tracingManager: TracingManager | null = null;
  _toolExecutor: ToolExecutor | null = null;
  // Created eagerly: it holds no resources.
  _backgroundTasks: BackgroundTaskRegistry = new BackgroundTaskRegistry("container");
  _llmInitialized = false;
  _memoryInitialized = false;
  _sessionInitialized = false;
  _langfuseInitialized = false;
  /** TS-only: the last Langfuse init waited for the SDK import, so the next access retries. */
  _langfuseDeferred = false;
  _tracingInitialized = false;
  _toolInitialized = false;
  // Never cached as null: a SYSTEM_ONE_BACKEND set after first access must still take effect.
  _systemOneClassifier: ISystemOneClassifier | null = null;

  constructor(config?: ContainerConfig | null) {
    this._config = config || new ContainerConfig();
  }

  // ---- LLM client -------------------------------------------------------------------------

  /** The LLM client, lazily initialized on first access. */
  get llmClient(): LLMClient {
    if (!this._llmInitialized && this._config.autoInitialize) this._initializeLlmClient();
    if (this._llmClient === null) {
      throw new Error("LLM client not initialized. Call set_llm_client() first.");
    }
    return this._llmClient;
  }

  _initializeLlmClient(): void {
    this._llmClient = new LLMClient(this._config.llmConfig ?? {});
    this._llmInitialized = true;
    logger.debug("LLM client initialized via container");
  }

  /** Set a custom LLM client (any object implementing ILLMClient). */
  setLlmClient(client: LLMClient | ILLMClient | null): void {
    this._llmClient = client as LLMClient | null;
    this._llmInitialized = true;
  }

  /** Is the LLM client available? */
  hasLlmClient(): boolean {
    return this._llmInitialized && this._llmClient !== null;
  }

  // ---- Memory client ----------------------------------------------------------------------

  /** The memory client; null when memory is disabled. */
  get memoryClient(): MemoryClient | null {
    if (!this._config.enableMemory) return null;
    if (!this._memoryInitialized && this._config.autoInitialize) this._initializeMemoryClient();
    return this._memoryClient;
  }

  _initializeMemoryClient(): void {
    const config = new MemoryConfig(this._config.memoryConfig ?? {});
    this._memoryClient = new MemoryClient({ config });
    this._memoryInitialized = true;
    logger.debug("Memory client initialized via container");
  }

  /** Set a custom memory client (any object implementing IMemoryClient). */
  setMemoryClient(client: MemoryClient | IMemoryClient | null): void {
    this._memoryClient = client as MemoryClient | null;
    this._memoryInitialized = true;
  }

  /** Is the memory client available and enabled? */
  hasMemoryClient(): boolean {
    return (
      this._config.enableMemory &&
      this._memoryInitialized &&
      (this._memoryClient?.isEnabled ?? false)
    );
  }

  // ---- Session client ---------------------------------------------------------------------

  /** The session client; null when sessions are disabled. */
  get sessionClient(): SessionClient | null {
    if (!this._config.enableSession) return null;
    if (!this._sessionInitialized && this._config.autoInitialize) this._initializeSessionClient();
    return this._sessionClient;
  }

  /** The session provider; null when sessions are disabled. */
  get sessionProvider(): BaseSessionProvider | null {
    if (!this._config.enableSession) return null;
    if (!this._sessionInitialized && this._config.autoInitialize) this._initializeSessionClient();
    return this._sessionClient ? this._sessionClient.provider : null;
  }

  /**
   * The registered external-service connectors (redis, vector_store, temporal); registers the
   * built-ins on first access. Use `healthCheckAll()` from `@shyftlabs/continuum-connectors` to probe all.
   */
  get connectors(): Record<string, BaseConnector<unknown>> {
    registerDefaultConnectors();
    return allConnectors();
  }

  /** The shared background task registry, drained during `shutdown()`. */
  get backgroundTasks(): BackgroundTaskRegistry {
    return this._backgroundTasks;
  }

  // The provider is not created here: SessionClient resolves it lazily on first use, so
  // constructing the container never opens a connection.
  _initializeSessionClient(): void {
    const config = new SessionConfig(this._config.sessionConfig ?? {});
    this._sessionClient = new SessionClient({
      sessionConfig: config,
      backgroundTasks: this.backgroundTasks,
    });
    this._sessionInitialized = true;
    logger.debug("Session client initialized via container");
  }

  /** Set a custom session client (any object implementing ISessionClient), optionally with a provider. */
  setSessionClient(
    client: SessionClient | ISessionClient | null,
    provider: BaseSessionProvider | null = null,
  ): void {
    this._sessionClient = client as SessionClient | null;
    if (client && provider) (client as SessionClient).setProvider(provider);
    this._sessionInitialized = true;
  }

  /** Is the session client available and enabled? */
  hasSessionClient(): boolean {
    return this._config.enableSession && this._sessionInitialized && this._sessionClient !== null;
  }

  // ---- Langfuse client --------------------------------------------------------------------

  /** The Langfuse client; null when Langfuse is disabled. */
  get langfuseClient(): unknown {
    if (!this._config.enableLangfuse) return null;
    if (!this._langfuseInitialized && this._config.autoInitialize) {
      this._initializeLangfuseClient();
    }
    return this._langfuseClient;
  }

  _initializeLangfuseClient(): void {
    type LangfuseProviderLike = { isEnabled: boolean; client: unknown } | null;
    // A retry reuses the provider observabilityReady() registered meanwhile (no second SDK client).
    const ready =
      this._langfuseDeferred && (getProvider("langfuse") as LangfuseProviderLike)?.isEnabled;
    if (!ready) initializeObservability(new ObservabilityConfig(this._config.langfuseConfig ?? {}));
    const provider = getProvider("langfuse") as LangfuseProviderLike;
    this._langfuseClient = provider?.isEnabled ? provider.client : null;
    // TS-only: while the `langfuse` import is pending, do not cache null; retry on next access.
    this._langfuseDeferred = this._langfuseClient === null && isObservabilityDeferred();
    this._langfuseInitialized = !this._langfuseDeferred;
    logger.debug("Observability providers initialized via container");
  }

  /** Set a custom Langfuse client. */
  setLangfuseClient(client: unknown): void {
    this._langfuseClient = client ?? null;
    this._langfuseInitialized = true;
  }

  /** Is the Langfuse client available and enabled? */
  hasLangfuseClient(): boolean {
    return (
      this._config.enableLangfuse && this._langfuseInitialized && this._langfuseClient !== null
    );
  }

  // ---- Tracing manager --------------------------------------------------------------------

  /** The tracing manager; null when Langfuse is disabled. */
  get tracingManager(): TracingManager | null {
    if (!this._config.enableLangfuse) return null;
    if (!this._tracingInitialized && this._config.autoInitialize) {
      this._tracingManager = tracingManagerFactory.create();
      this._tracingInitialized = true;
      logger.debug("Tracing manager initialized via container");
    }
    return this._tracingManager;
  }

  /** Set a custom tracing manager. */
  setTracingManager(manager: TracingManager | null): void {
    this._tracingManager = manager;
    this._tracingInitialized = true;
  }

  // ---- Tool executor ----------------------------------------------------------------------

  /** The global tool executor. */
  get toolExecutor(): ToolExecutor | null {
    return this._toolExecutor;
  }

  /** Set a custom tool executor. */
  setToolExecutor(executor: ToolExecutor | null): void {
    this._toolExecutor = executor;
    this._toolInitialized = true;
  }

  /** Is a tool executor available? */
  hasToolExecutor(): boolean {
    return this._toolExecutor !== null;
  }

  // ---- System One classifier --------------------------------------------------------------

  /**
   * The default System One backend for seams that opted in, or null. Built from
   * `SYSTEM_ONE_BACKEND` on first access when none was set; having one enables nothing.
   */
  get systemOneClassifier(): ISystemOneClassifier | null {
    if (this._systemOneClassifier === null && this._config.autoInitialize) {
      const spec = settings.systemOneBackend;
      if (spec) this._systemOneClassifier = resolveClassifier(spec);
    }
    return this._systemOneClassifier;
  }

  /** Set the default System One backend (any ISystemOneClassifier). */
  setSystemOneClassifier(classifier: ISystemOneClassifier | null): void {
    this._systemOneClassifier = classifier;
  }

  /** Is a backend already set or built? Builds nothing. */
  hasSystemOneClassifier(): boolean {
    return this._systemOneClassifier !== null;
  }

  // ---- Lifecycle --------------------------------------------------------------------------

  /** Clear every client and initialization flag (for tests); use `shutdown()` for async cleanup. */
  reset(): void {
    this._llmClient = null;
    this._memoryClient = null;
    this._sessionClient = null;
    this._langfuseClient = null;
    this._tracingManager = null;
    this._toolExecutor = null;
    this._systemOneClassifier = null;
    this._backgroundTasks = new BackgroundTaskRegistry("container");
    this._llmInitialized = false;
    this._memoryInitialized = false;
    this._sessionInitialized = false;
    this._langfuseInitialized = false;
    this._tracingInitialized = false;
    this._toolInitialized = false;
    logger.debug("Container reset - all clients cleared");
  }

  /**
   * Gracefully shut down every client. With `shared_services_enabled`, Langfuse, the tracing
   * manager and the Redis connections are left alone (they belong to the shared service).
   */
  async shutdown(): Promise<void> {
    await shutdownContainer(this);
  }

  /** `async with container:` (Python `__aexit__`): shuts down on dispose. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.shutdown();
  }

  /** Initialize every enabled client; returns each client's initialization status. */
  initializeAll(): Record<string, boolean> {
    const results: Record<string, boolean> = {};
    try {
      void this.llmClient;
      results.llm = true;
    } catch (e) {
      logger.error("Failed to initialize LLM client: %s", e);
      results.llm = false;
    }
    if (this._config.enableMemory) {
      try {
        void this.memoryClient;
        results.memory = this._memoryClient?.isEnabled ?? false;
      } catch (e) {
        logger.error("Failed to initialize Memory client: %s", e);
        results.memory = false;
      }
    }
    if (this._config.enableSession) {
      try {
        void this.sessionClient;
        results.session = this._sessionClient !== null;
      } catch (e) {
        logger.error("Failed to initialize Session client: %s", e);
        results.session = false;
      }
    }
    if (this._config.enableLangfuse) {
      try {
        void this.langfuseClient;
        results.langfuse = this._langfuseClient !== null;
      } catch (e) {
        logger.error("Failed to initialize Langfuse client: %s", e);
        results.langfuse = false;
      }
    }
    return results;
  }
}

// ---- Global container ---------------------------------------------------------------------

let globalContainer: Container | null = null;

/** The global dependency injection container; `config` applies only on first creation. */
export function getContainer(config?: ContainerConfig | null): Container {
  globalContainer ??= new Container(config);
  return globalContainer;
}

/** Reset the global container and the memory and session globals (for tests). */
export function resetContainer(): void {
  if (globalContainer !== null) {
    globalContainer.reset();
    globalContainer = null;
  }
  resetGlobalMemory();
  resetGlobalSession();
}

/** Test hook (spec 06 §5.2 patchability rule): replace the global container; null resets it. */
export function __setForTests(container: Container | null): void {
  globalContainer = container;
}

// Leaf packages (agent, session, memory, llm, system-one) reach the container through core's locator.
setContainerLocator(() => getContainer());
