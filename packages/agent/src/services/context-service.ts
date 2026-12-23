// Port of continuum/agent/services/context_service.py: run state creation and persistence.
import type { BaseAgent } from "../base.js";
import type { RunnerConfig } from "../config.js";
import type { IContextService } from "../interfaces/service-interface.js";
import { getGlobalStateManager, type RunStateManager } from "../persistence/state.js";
import { RunStatus } from "../types/enums.js";
import type { RunContext } from "../types/run-context.js";
import { RunState } from "../types/run-state.js";

/** Options of {@link ContextService}. */
export interface ContextServiceOptions {
  /** Run state manager (the global one when omitted). */
  stateManager?: RunStateManager | null;
  /** Runner configuration. */
  config?: RunnerConfig | null;
}

/** Service for context and state management: creates, saves and loads run state. */
export class ContextService implements IContextService {
  private _stateManager: RunStateManager | null;
  private readonly _config: RunnerConfig | null;

  constructor(options: ContextServiceOptions = {}) {
    this._stateManager = options.stateManager ?? null;
    this._config = options.config ?? null;
  }

  /** The state manager; the global one is resolved on first use. */
  get stateManager(): RunStateManager {
    if (this._stateManager === null) this._stateManager = getGlobalStateManager();
    return this._stateManager;
  }

  /** TS-only: the secret that signs paused run states, if any (RunnerConfig.runStateSecret). */
  get runStateSecret(): string | null {
    return this._config?.runStateSecret ?? null;
  }

  /** Create the initial run state, persisting it when `config.persistState` is on. */
  async createRunState(agent: BaseAgent, context: RunContext): Promise<RunState> {
    const runState = new RunState({
      runId: context.runId,
      sessionId: context.sessionId,
      userId: context.userId,
      currentAgent: agent.name,
      entryAgent: agent.name,
      agentStack: [agent.name],
      maxTurns: context.maxTurns,
      traceId: context.traceId,
      status: RunStatus.RUNNING,
    });
    if (this._config?.persistState) await this.stateManager.save(runState);
    return runState;
  }

  /** Save run state (only when `config.persistState` is on). */
  async saveRunState(state: RunState): Promise<void> {
    if (this._config?.persistState) await this.stateManager.save(state);
  }

  /** Load run state; always asks the state manager. */
  async loadRunState(runId: string): Promise<RunState | null> {
    return this.stateManager.load(runId);
  }
}
