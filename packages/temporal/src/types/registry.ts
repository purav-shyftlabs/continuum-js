// Port of continuum/temporal/registry.py. Python's threading.Lock is not needed: no method awaits,
// so each one runs atomically on the event loop. Each worker_thread gets its own module, hence its
// own registry.
import type { AgentRunner, BaseAgent } from "./agent.js";
import { AgentNotRegisteredError } from "./exceptions.js";
import type { NotificationParams } from "./models.js";

export type RunnerFactory = () => AgentRunner;
export type NotificationHandler = (params: NotificationParams) => unknown;

/**
 * Registry of agents available to Temporal activities. Users register their agents here;
 * activities look them up by name at runtime. Also stores an AgentRunner factory.
 */
export class AgentRegistry {
  private _agents = new Map<string, BaseAgent>();
  private _runnerFactory: RunnerFactory | null = null;
  private _runner: AgentRunner | null = null;
  private _notificationHandler: NotificationHandler | null = null;

  /** Register an agent by its name. */
  register(agent: BaseAgent): void {
    this._agents.set(agent.name, agent);
  }

  /** Register multiple agents. */
  registerMany(agents: Iterable<BaseAgent>): void {
    for (const agent of agents) this._agents.set(agent.name, agent);
  }

  /** Get agent by name. Throws AgentNotRegisteredError if missing. */
  get(name: string): BaseAgent {
    const agent = this._agents.get(name);
    if (agent === undefined) {
      throw new AgentNotRegisteredError(`Agent '${name}' is not registered`, {
        agentName: name,
        availableAgents: this.listAgents(),
      });
    }
    return agent;
  }

  /** List all registered agent names (insertion order). */
  listAgents(): string[] {
    return [...this._agents.keys()];
  }

  /** Set factory for creating AgentRunner instances; drops the cached runner. */
  setRunnerFactory(factory: RunnerFactory): void {
    this._runnerFactory = factory;
    this._runner = null;
  }

  /** Get or create the AgentRunner (created once from the factory, then cached). */
  getRunner(): AgentRunner {
    if (this._runner !== null) return this._runner;
    if (this._runnerFactory === null) {
      // Python falls back to `AgentRunner()` here; that default lands with @shyftlabs/continuum-agent (01-WP6).
      throw new Error(
        "No runner factory set: the default AgentRunner needs @shyftlabs/continuum-agent (01-WP6); call setRunnerFactory() first",
      );
    }
    this._runner = this._runnerFactory();
    return this._runner;
  }

  /** Set handler for approval notifications. */
  setNotificationHandler(handler: NotificationHandler): void {
    this._notificationHandler = handler;
  }

  /** Get the notification handler. */
  getNotificationHandler(): NotificationHandler | null {
    return this._notificationHandler;
  }

  /** Remove all registered agents and reset runner, factory and handler. */
  clear(): void {
    this._agents.clear();
    this._runner = null;
    this._runnerFactory = null;
    this._notificationHandler = null;
  }
}

let globalRegistry: AgentRegistry | null = null;

/** Get the global agent registry (singleton). */
export function getAgentRegistry(): AgentRegistry {
  globalRegistry ??= new AgentRegistry();
  return globalRegistry;
}

/** Reset the global registry (for testing). */
export function resetAgentRegistry(): void {
  globalRegistry = null;
}
