// Port of continuum/temporal/worker.py: one Temporal worker serving the built-in workflows and
// activities plus user-registered ones. Node only (the worker runs on the native Rust core).
//
// TS workflows cannot be passed as classes: the worker bundles them from a module path. So custom
// workflows are registered as module paths and the manager writes an entry file that re-exports the
// built-ins and every registered module.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getLogger, pyStr } from "@shyftlabs/continuum-core";
import type { Connection } from "@temporalio/client";
import type { NativeConnection, Worker } from "@temporalio/worker";
import { run_agent_activity, send_notification_activity } from "./activities.js";
import { getTemporalClient, type TemporalClient } from "./client.js";
import { type AgentRegistry, getAgentRegistry, TemporalConfig } from "./types/index.js";

const logger = getLogger("continuum.temporal.worker");

/** AgentWorkflow, SequentialAgentWorkflow, ParallelAgentWorkflow, LoopAgentWorkflow. */
const BUILT_IN_WORKFLOWS = 4;

// biome-ignore lint/suspicious/noExplicitAny: activities take any payload, as Temporal's own type.
type ActivityFn = (...args: any[]) => Promise<unknown>;

/** The bundle entry of the built-in workflows: dist/workflows/index.js, or the .ts source in tests. */
function builtInWorkflowsPath(): string {
  const js = new URL("./workflows/index.js", import.meta.url);
  return fileURLToPath(existsSync(js) ? js : new URL("./workflows/index.ts", import.meta.url));
}

/** Manages Temporal workers for the SDK. */
export class WorkerManager {
  private readonly _client: TemporalClient;
  private readonly _registry: AgentRegistry;
  private readonly _config: TemporalConfig;
  private _worker: Worker | null = null;
  private _runPromise: Promise<void> | null = null;
  private _connection: NativeConnection | null = null;
  private _entryDir: string | null = null;
  private readonly _customWorkflows: string[] = [];
  private readonly _customActivities: Record<string, ActivityFn> = {};
  private _running = false;

  constructor(client: TemporalClient, registry: AgentRegistry, config?: TemporalConfig | null) {
    this._client = client;
    this._registry = registry;
    this._config = config ?? TemporalConfig.fromSettings();
  }

  /** The agent registry the activities read (the global one; kept for Python parity). */
  get registry(): AgentRegistry {
    return this._registry;
  }

  /**
   * Start the worker on `taskQueue` (default: the configured queue). Registers the built-in
   * activities and workflows plus any user-registered custom ones. The client must be connected.
   */
  async start(taskQueue?: string | null): Promise<void> {
    if (this._running) {
      logger.warning("Worker already running");
      return;
    }
    const queue = taskQueue || this._config.task_queue;
    const raw = this._client.rawClient;
    const { NativeConnection, Worker } = await import("@temporalio/worker");

    let workflowsPath = builtInWorkflowsPath();
    let bundlerOptions: Parameters<typeof Worker.create>[0]["bundlerOptions"];
    if (this._customWorkflows.length) {
      // realpath: the bundler's entry lookup misses a symlinked tmpdir (/var -> /private/var on macOS).
      this._entryDir = realpathSync(mkdtempSync(join(tmpdir(), "continuum-workflows-")));
      const lines = [workflowsPath, ...this._customWorkflows].map(
        (p) => `export * from ${JSON.stringify(p)};`,
      );
      workflowsPath = join(this._entryDir, "workflows.ts");
      writeFileSync(workflowsPath, `${lines.join("\n")}\n`);
      // The entry lives in a temp dir: let it resolve the SDK's own modules from this package.
      const sdk = createRequire(import.meta.url).resolve("@temporalio/workflow");
      const modules = sdk.slice(0, sdk.lastIndexOf("node_modules") + "node_modules".length);
      bundlerOptions = {
        webpackConfigHook: (config) => {
          config.resolve ??= {};
          config.resolve.modules = [...(config.resolve.modules ?? ["node_modules"]), modules];
          return config;
        },
      };
    }
    const activities: Record<string, ActivityFn> = {
      run_agent_activity,
      send_notification_activity,
      ...this._customActivities,
    };

    // shortcut: the worker's NativeConnection is opened here from the client's address and the
    // config's TLS/API key; move to TemporalConnector.connectNative() when the connectors group has it.
    this._connection = await NativeConnection.connect({
      address: (raw.connection as Connection).options.address,
      tls: this._config.tls ? true : undefined,
      apiKey: this._config.api_key || undefined,
    });
    try {
      this._worker = await Worker.create({
        connection: this._connection,
        namespace: raw.options.namespace,
        taskQueue: queue,
        workflowsPath,
        bundlerOptions,
        activities,
      });
    } catch (e) {
      await this.release();
      throw e;
    }
    this._runPromise = this._worker.run();
    this._running = true;
    logger.info(
      "Temporal worker started on queue '%s' (%s workflows, %s activities)",
      queue,
      BUILT_IN_WORKFLOWS + this._customWorkflows.length,
      Object.keys(activities).length,
    );
  }

  /** Gracefully shut down the worker. */
  async stop(): Promise<void> {
    if (!this._running || this._worker === null) return;
    this._worker.shutdown();
    await this._runPromise?.catch(() => {});
    await this.release();
    this._running = false;
    this._worker = null;
    this._runPromise = null;
    logger.info("Temporal worker stopped");
  }

  private async release(): Promise<void> {
    try {
      await this._connection?.close();
    } catch (e) {
      logger.debug("Non-critical: could not close the worker connection: %s", pyStr(e));
    }
    this._connection = null;
    if (this._entryDir) rmSync(this._entryDir, { recursive: true, force: true });
    this._entryDir = null;
  }

  /** Register a module of custom workflows by path (TS for Python's `register_workflow(cls)`). */
  registerWorkflowsModule(path: string): void {
    this._customWorkflows.push(path);
  }

  /** Register a custom activity under its Temporal activity type name. */
  registerActivity(name: string, fn: ActivityFn): void {
    this._customActivities[name] = fn;
  }

  get isRunning(): boolean {
    return this._running;
  }
}

let globalWorkerManager: WorkerManager | null = null;

/** Get the global worker manager (singleton). */
export function getWorkerManager(
  client?: TemporalClient | null,
  registry?: AgentRegistry | null,
): WorkerManager {
  globalWorkerManager ??= new WorkerManager(
    client ?? getTemporalClient(),
    registry ?? getAgentRegistry(),
  );
  return globalWorkerManager;
}

/** Reset the global worker manager (for testing). */
export function resetWorkerManager(): void {
  globalWorkerManager = null;
}
