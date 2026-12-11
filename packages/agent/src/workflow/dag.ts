// Port of continuum/agent/workflow/dag.py: DAGAgent, a dependency-aware parallel workflow. Stages
// without dependencies start at once; a stage starts when its last dependency finishes, so
// independent branches run concurrently.
import { getLogger, pyJsonDumps, pySlice, pyStr } from "@shyftlabs/continuum-core";
import { SpanScope } from "@shyftlabs/continuum-observability";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import {
  AgentConfigurationError,
  WorkflowError,
  type WorkflowErrorOptions,
} from "../exceptions.js";
import { FailStrategy, MergeStrategy, ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { pyError } from "../utils/py-compat.js";
import { totalUsage } from "./parallel.js";
import type { WorkflowRunner } from "./types.js";

const logger = getLogger("continuum.agent.workflow.dag");

/** Base error for DAGAgent failures. */
export class DAGError extends WorkflowError {
  static {
    DAGError.prototype.name = "DAGError";
  }
}

/** Raised when a cycle is detected in the dependency graph. */
export class DAGCycleError extends DAGError {
  static {
    DAGCycleError.prototype.name = "DAGCycleError";
  }
  cyclePath: string[];
  constructor(cyclePath: string[], options: WorkflowErrorOptions = {}) {
    super(`Cycle detected in DAG: ${cyclePath.join(" → ")}`, options);
    this.cyclePath = cyclePath;
  }
}

/** Raised when a stage fails and fail_strategy is FAIL_FAST. */
export class DAGStageError extends DAGError {
  static {
    DAGStageError.prototype.name = "DAGStageError";
  }
  stageId: string;
  constructor(stageId: string, cause: unknown, options: WorkflowErrorOptions = {}) {
    super(`Stage '${stageId}' failed: ${pyStr(cause)}`, {
      ...options,
      originalError: cause as Error,
    });
    this.stageId = stageId;
    this.context.failed_agent = stageId;
  }
}

/** One node in the DAG: `stageId` (used in `dependsOn` lists), the agent, its dependencies. */
export class DAGStage {
  stageId: string;
  agent: BaseAgent;
  dependsOn: string[];
  constructor(init: { stageId: string; agent: BaseAgent; dependsOn?: string[] }) {
    this.stageId = init.stageId;
    this.agent = init.agent;
    this.dependsOn = init.dependsOn ?? [];
  }
}

/** Constructor fields of {@link DAGAgent} (stages are added with `addStage`). */
export interface DAGAgentInit extends BaseAgentInit {
  /** How to combine multiple predecessor outputs and multiple terminal outputs. */
  mergeStrategy?: MergeStrategy;
  /** Whether to stop when any stage raises. */
  failStrategy?: FailStrategy;
  /** Agent whose memory_config governs post-execution memory writes (null: none). */
  memoryAgent?: BaseAgent | null;
}

/** Python `asyncio.Event` as a promise that resolves once. */
interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  isSet: boolean;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const d = { isSet: false } as Deferred;
  d.promise = new Promise<void>((r) => {
    resolve = r;
  });
  d.resolve = () => {
    d.isSet = true;
    resolve();
  };
  return d;
}

/**
 * Executes agents in dependency order with automatic parallelism. Each stage receives its
 * predecessors' outputs (merged by `mergeStrategy`), or the original input when it has none. The
 * final result is the output of the terminal stage(s), merged the same way when there are several.
 */
export class DAGAgent extends BaseAgent {
  // Python `field(init=False)`: not settable from options.
  readonly _stages: Map<string, DAGStage> = new Map();
  mergeStrategy: MergeStrategy;
  failStrategy: FailStrategy;
  memoryAgent: BaseAgent | null;

  constructor(init: DAGAgentInit) {
    super(init);
    this.mergeStrategy = init.mergeStrategy ?? MergeStrategy.CONCATENATE;
    this.failStrategy = init.failStrategy ?? FailStrategy.FAIL_FAST;
    this.memoryAgent = init.memoryAgent ?? null;
    if (!this.name) throw new AgentConfigurationError("DAGAgent name is required");
  }

  protected override validate(): void {}
  protected override checkSecurityPosture(): void {}

  /**
   * Register a stage; returns `this` so calls can be chained. Throws `ValueError` when `stageId` is
   * already registered or a dependency has not been registered yet.
   */
  addStage(stageId: string, agent: BaseAgent, dependsOn: string[] | null = null): this {
    if (this._stages.has(stageId)) {
      throw pyError("ValueError", `DAGAgent '${this.name}': stage '${stageId}' already registered`);
    }
    const deps = dependsOn || [];
    for (const dep of deps) {
      if (!this._stages.has(dep)) {
        throw pyError(
          "ValueError",
          `DAGAgent '${this.name}': stage '${stageId}' depends on '${dep}' which has not been registered yet`,
        );
      }
    }
    this._stages.set(stageId, new DAGStage({ stageId, agent, dependsOn: deps }));
    return this;
  }

  /** Run the DAG and return the terminal stage output(s). */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<AgentResponse> {
    if (this._stages.size === 0) {
      throw new AgentConfigurationError(`DAGAgent '${this.name}' has no stages`);
    }
    this.validateNoCycles();

    const span = new SpanScope(`workflow.dag.${this.name}`, {
      input: {
        input_preview: inputText ? pySlice(inputText, 0, 500) : null,
        stage_count: this._stages.size,
        stages: [...this._stages.keys()],
      },
      metadata: { workflow_type: "dag" },
    });
    return span.runAsync(async (workflowSpan) => {
      context.suppressSessionLog = true;
      const results = await this.runDag(inputText, runner, context);

      const successful = new Map<string, AgentResponse>();
      const errors = new Map<string, string>();
      for (const [sid, res] of results) {
        if (res instanceof AgentResponse) successful.set(sid, res);
        else errors.set(sid, pyStr(res));
      }
      if (successful.size === 0) {
        return new AgentResponse({
          content: "All DAG stages failed",
          agentName: this.name,
          status: ResponseStatus.ERROR,
          error: [...errors].map(([k, v]) => `${k}: ${v}`).join("; "),
        });
      }

      // Terminal stages: those no other stage depends on.
      const hasSuccessor = new Set([...this._stages.values()].flatMap((s) => s.dependsOn));
      const terminalIds = [...this._stages.keys()].filter(
        (sid) => !hasSuccessor.has(sid) && successful.has(sid),
      );
      const content =
        terminalIds.length === 1
          ? successful.get(terminalIds[0] as string)?.content || ""
          : this.merge(
              new Map(terminalIds.map((sid) => [sid, successful.get(sid)?.content || ""])),
            );

      const usage = totalUsage(successful.values());
      workflowSpan.setOutput({
        success: true,
        stages_executed: [...successful.keys()],
        stages_failed: [...errors.keys()],
        total_tokens: usage.totalTokens,
      });

      if (context.sessionId) {
        await runner.saveTurn(context.sessionId, inputText, content, { agent: this.memoryAgent });
      }
      return new AgentResponse({
        content,
        agentName: this.name,
        status: ResponseStatus.SUCCESS,
        usage,
        agentsUsed: [...successful.keys()],
      });
    });
  }

  /**
   * Execute all stages with event-based dependency gating: every stage starts at once and waits
   * for each dependency (or the FAIL_FAST abort) before running. `results` is in completion order.
   */
  private async runDag(
    originalInput: string,
    runner: WorkflowRunner,
    context: RunContext,
  ): Promise<Map<string, AgentResponse | unknown>> {
    const results = new Map<string, AgentResponse | unknown>();
    const events = new Map([...this._stages.keys()].map((sid) => [sid, deferred()]));
    const abort = deferred(); // set on FAIL_FAST to stop waiting stages early

    const runStage = async (stage: DAGStage): Promise<void> => {
      for (const dep of stage.dependsOn) {
        // Wait until the dependency finishes OR abort is triggered (Python `_wait_any`).
        await Promise.race([(events.get(dep) as Deferred).promise, abort.promise]);
        if (abort.isSet) return;
      }
      let stageInput = originalInput;
      if (stage.dependsOn.length > 0) {
        const pred = new Map<string, string>();
        for (const dep of stage.dependsOn) {
          const r = results.get(dep);
          pred.set(dep, r instanceof AgentResponse ? r.content || "" : "");
        }
        stageInput = this.merge(pred);
      }
      const stageSpan = new SpanScope(`workflow.dag.stage.${stage.stageId}`, {
        input: { stage_id: stage.stageId, depends_on: stage.dependsOn },
      });
      await stageSpan.runAsync(async () => {
        try {
          results.set(stage.stageId, await runner.run(stage.agent, stageInput, { context }));
        } catch (e) {
          logger.error("DAGAgent '%s': stage '%s' failed: %s", this.name, stage.stageId, e);
          results.set(stage.stageId, e);
          if (this.failStrategy === FailStrategy.FAIL_FAST) abort.resolve();
        } finally {
          (events.get(stage.stageId) as Deferred).resolve(); // always unblock dependants
        }
      });
    };

    await Promise.all([...this._stages.values()].map(runStage));

    if (this.failStrategy === FailStrategy.FAIL_FAST) {
      for (const [sid, res] of results) {
        if (!(res instanceof AgentResponse)) throw new DAGStageError(sid, res);
      }
    }
    return results;
  }

  /** Combine multiple predecessor outputs into one input string. */
  private merge(outputs: Map<string, string>): string {
    if (outputs.size === 0) return "";
    if (outputs.size === 1) return outputs.values().next().value as string;
    if (this.mergeStrategy === MergeStrategy.STRUCTURED) return pyJsonDumps(outputs, { indent: 2 });
    return [...outputs].map(([sid, text]) => `## ${sid}\n${text}`).join("\n\n");
  }

  /** DFS cycle detection; throws DAGCycleError when a cycle exists. */
  validateNoCycles(): void {
    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map([...this._stages.keys()].map((sid) => [sid, WHITE]));
    const path: string[] = [];
    const dfs = (sid: string): void => {
      color.set(sid, GRAY);
      path.push(sid);
      for (const dep of (this._stages.get(sid) as DAGStage).dependsOn) {
        if (color.get(dep) === GRAY) {
          throw new DAGCycleError([...path.slice(path.indexOf(dep)), dep]);
        }
        if (color.get(dep) === WHITE) dfs(dep);
      }
      path.pop();
      color.set(sid, BLACK);
    };
    for (const sid of this._stages.keys()) if (color.get(sid) === WHITE) dfs(sid);
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      stages: [...this._stages.values()].map((s) => ({
        stage_id: s.stageId,
        agent: s.agent.name,
        depends_on: s.dependsOn,
      })),
      merge_strategy: this.mergeStrategy,
      fail_strategy: this.failStrategy,
      workflow_type: "dag",
    };
  }
}

DAGAgent.prototype.execute = publishActivePolicy(DAGAgent.prototype.execute);

/** Options of {@link createDagAgent}. */
export interface CreateDagAgentOptions {
  mergeStrategy?: MergeStrategy;
  failStrategy?: FailStrategy;
  memoryAgent?: BaseAgent | null;
}

/**
 * Create a DAGAgent from `[stageId, agent, dependsOn]` tuples, registered in list order (each
 * stage's dependencies must appear earlier in the list).
 */
export function createDagAgent(
  name: string,
  stages: [string, BaseAgent, string[]][],
  options: CreateDagAgentOptions = {},
): DAGAgent {
  const dag = new DAGAgent({
    name,
    mergeStrategy: options.mergeStrategy ?? MergeStrategy.CONCATENATE,
    failStrategy: options.failStrategy ?? FailStrategy.FAIL_FAST,
    memoryAgent: options.memoryAgent ?? null,
  });
  for (const [stageId, agent, dependsOn] of stages) dag.addStage(stageId, agent, dependsOn);
  return dag;
}
