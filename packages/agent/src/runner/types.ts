// The option and client types of AgentRunner (kept apart so runner/index.ts stays one concern).
import type { IContainer } from "@shyftlabs/continuum-core";
import type { BaseAgent } from "../base.js";
import type { RunnerConfig } from "../config.js";
import type { ExecutorLLMClient } from "../execution/executor.js";
import type { RunStateManager } from "../persistence/state.js";
import type { MemoryServiceClient } from "../services/memory-service.js";
import type { SessionServiceClient } from "../services/session-service.js";
import type { ToolServiceExecutor } from "../services/tool-service.js";
import type { PreflightSessionClient, RunnerToolExecutorHooks } from "./prepare.js";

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
