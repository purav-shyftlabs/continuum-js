// Port of continuum/temporal/client.py: a thin wrapper over the @temporalio/client Client.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { getLogger, pyStr } from "@shyftlabs/continuum-core";
import type { Client, WorkflowHandle, WorkflowStartOptions } from "@temporalio/client";
import { TemporalConfig, TemporalConnectionError } from "./types/index.js";

const logger = getLogger("continuum.temporal.client");

// @shyftlabs/continuum-connectors depends on this package, so it is loaded by name at call time (Python's lazy
// import); a literal specifier would make the two packages' type builds depend on each other.
// shortcut: not declared as a peer (pnpm would link a build cycle); it resolves when installed beside
// this package (the `continuum` umbrella depends on both). Declare it if a standalone install needs it.
const CONNECTORS = "@shyftlabs/continuum-connectors/temporal";

/**
 * Load `@shyftlabs/continuum-connectors/temporal`: by name first, then from the application (`cwd`). A linked
 * or workspace install resolves bare names from this package's real path, which never sees the app's
 * node_modules. Exported for tests.
 */
export async function loadConnectors(
  importer: (url: string) => Promise<unknown> = (url) => import(url),
  cwd: string = process.cwd(),
): Promise<unknown> {
  try {
    return await importer(CONNECTORS);
  } catch (e) {
    if ((e as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND") throw e;
    let resolved: string;
    try {
      resolved = createRequire(pathToFileURL(`${cwd}/`)).resolve(CONNECTORS);
    } catch {
      throw e;
    }
    // require.resolve picks the CJS entry; load the ESM twin (tsup emits both) as a bare import would.
    return await importer(pathToFileURL(resolved.replace(/\.cjs$/, ".js")).href);
  }
}

interface Connector {
  connect(host?: string | null, namespace?: string | null): Promise<Client>;
}

/** Extra `client.workflow.start` options (Python `**kwargs`). */
export type StartWorkflowOptions = Partial<Omit<WorkflowStartOptions, "args">> & {
  /** Workflow id; default `workflow-<16 hex>`. */
  id?: string;
  /** Default: the configured task queue. */
  taskQueue?: string;
  /** Milliseconds or a duration string; default `workflow_execution_timeout` seconds. */
  executionTimeout?: WorkflowStartOptions["workflowExecutionTimeout"];
};

/** Thin ergonomic wrapper over the `@temporalio/client` Client. */
export class TemporalClient {
  private readonly _config: TemporalConfig;
  private _client: Client | null = null;

  constructor(config?: TemporalConfig | null) {
    this._config = config ?? TemporalConfig.fromSettings();
  }

  /**
   * Connect to Temporal server. Uses settings defaults if not provided.
   *
   * Delegates the actual connection (TLS / API key) to the TemporalConnector, the single source of
   * truth for Temporal connections.
   */
  async connect(host?: string | null, namespace?: string | null): Promise<void> {
    const { TemporalConnector } = (await loadConnectors()) as {
      TemporalConnector: new (config: TemporalConfig) => Connector;
    };
    this._client = await new TemporalConnector(this._config).connect(host, namespace);
  }

  /** Disconnect from Temporal server (closes the client's gRPC connection). */
  async disconnect(): Promise<void> {
    if (this._client !== null) {
      try {
        await this._client.connection.close();
      } catch (e) {
        logger.debug("Non-critical: could not release bridge client: %s", pyStr(e));
      }
      this._client = null;
    }
    logger.info("Disconnected from Temporal");
  }

  get isConnected(): boolean {
    return this._client !== null;
  }

  /** Access the underlying Temporal client. */
  get rawClient(): Client {
    if (this._client === null)
      throw new TemporalConnectionError("Not connected to Temporal server");
    return this._client;
  }

  /** Start any workflow (by type name, e.g. `"AgentWorkflow"`). */
  async startWorkflow(
    workflow: string,
    arg: unknown,
    options: StartWorkflowOptions = {},
  ): Promise<WorkflowHandle> {
    const { id, taskQueue, executionTimeout, ...rest } = options;
    const workflowId = id || `workflow-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const queue = taskQueue || this._config.task_queue;
    const timeout = executionTimeout || this._config.workflow_execution_timeout * 1000;
    const handle = await this.rawClient.workflow.start(workflow, {
      ...rest,
      args: [arg],
      workflowId,
      taskQueue: queue,
      workflowExecutionTimeout: timeout,
    });
    logger.info("Started workflow %s on queue %s", workflowId, queue);
    return handle;
  }

  /** Convenience: start the generic AgentWorkflow. */
  async runAgentWorkflow(
    input: unknown,
    options: { id?: string; taskQueue?: string } = {},
  ): Promise<WorkflowHandle> {
    return this.startWorkflow("AgentWorkflow", input, options);
  }

  /** Send a signal to a running workflow; an explicit `null` arg is sent, `undefined` is not. */
  async signalWorkflow(workflowId: string, signalName: string, arg?: unknown): Promise<void> {
    const handle = this.rawClient.workflow.getHandle(workflowId);
    await handle.signal(signalName, ...(arg === undefined ? [] : [arg]));
  }

  /** Query a running workflow. */
  async queryWorkflow(workflowId: string, queryName: string): Promise<unknown> {
    return this.rawClient.workflow.getHandle(workflowId).query(queryName);
  }

  /** Cancel a running workflow. */
  async cancelWorkflow(workflowId: string): Promise<void> {
    await this.rawClient.workflow.getHandle(workflowId).cancel();
  }

  /** Get the result of a completed workflow (`resultType` is ignored, as in Python). */
  async getWorkflowResult(workflowId: string, _resultType?: unknown): Promise<unknown> {
    return this.rawClient.workflow.getHandle(workflowId).result();
  }

  /** Get a handle to an existing workflow. */
  async getWorkflowHandle(workflowId: string): Promise<WorkflowHandle> {
    return this.rawClient.workflow.getHandle(workflowId);
  }
}

let globalClient: TemporalClient | null = null;

/** Get the global Temporal client (singleton). */
export function getTemporalClient(): TemporalClient {
  globalClient ??= new TemporalClient();
  return globalClient;
}

/** Reset the global client (for testing). */
export function resetTemporalClient(): void {
  globalClient = null;
}
