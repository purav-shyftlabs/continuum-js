// Port of continuum/agent/execution/handoff_executor.py: handoff validation, gating (depth, target,
// cycle, data-label policy, the target's input scanners) and recursive execution of the target.
import {
  compareCodePoints,
  detectInjectionPatterns,
  getLogger,
  isPlainObject,
  logContent,
  logOpts,
  pyJsonLoads,
  pyStr,
} from "@shyftlabs/continuum-core";
import { observe } from "@shyftlabs/continuum-observability";
import type { BaseAgent } from "../base.js";
import type { HandoffManager } from "../handoff/manager.js";
import type { IExecutor } from "../interfaces/executor-interface.js";
import type { IHandoffExecutor } from "../interfaces/handler-interface.js";
import { generateHandoffId } from "../types/enums.js";
import { type HandoffData, HandoffResult } from "../types/handoff.js";
import { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { scannerFailureReason } from "../utils/validation-utils.js";
import { formatMessages, formatTools, pyTruthy, pyTypeName } from "./format.js";

const logger = getLogger("continuum.agent.execution.handoff_executor");

type Dict = Record<string, unknown>;

/** The executor the target agent runs on (the run's `Executor`). */
export type HandoffLoopExecutor = Pick<IExecutor, "executeLoop">;

/** Constructor options of {@link HandoffExecutor}. */
export interface HandoffExecutorOptions {
  handoffManager?: HandoffManager | null;
  agentRegistry?: Record<string, BaseAgent> | null;
  /** Executor for recursive execution of the target agent. */
  executor?: HandoffLoopExecutor | null;
}

/** The run context fields a handoff reads (a `RunContext`). */
type SourceContext = Pick<
  RunContext,
  | "runId"
  | "sessionId"
  | "userId"
  | "conversationId"
  | "traceId"
  | "maxTurns"
  | "dataLabels"
  | "recorder"
  | "disableMemoryWrites"
>;

/** Executor for agent handoffs: prepares and executes handoffs to other agents. */
export class HandoffExecutor implements IHandoffExecutor {
  private readonly _handoffManager: HandoffManager | null;
  private readonly _agentRegistry: Record<string, BaseAgent>;
  private _executor: HandoffLoopExecutor | null;

  constructor(options: HandoffExecutorOptions = {}) {
    this._handoffManager = options.handoffManager ?? null;
    const registry = options.agentRegistry;
    // Python `agent_registry or {}`: an empty registry is replaced, not shared.
    this._agentRegistry = registry && Object.keys(registry).length > 0 ? registry : {};
    this._executor = options.executor ?? null;
  }

  /** Set the executor instance for recursive execution of target agents. */
  setExecutor(executor: HandoffLoopExecutor | null): void {
    this._executor = executor;
  }

  /** Register an agent for handoffs. */
  registerAgent(agent: BaseAgent): void {
    this._agentRegistry[agent.name] = agent;
  }

  /** Get a registered agent by name. */
  getAgent(name: string): BaseAgent | null {
    return Object.hasOwn(this._agentRegistry, name) ? (this._agentRegistry[name] ?? null) : null;
  }

  /**
   * Apply the target agent's input guards to an inbound handoff payload: the model-authored
   * `reason` / `context` and the transferred history body. Returns the blocking reason, or `null`
   * if allowed. Returns rather than throws: the caller turns a reason into a failed
   * HandoffResult, where an escaping exception would crash the run. A crashing scanner blocks
   * (fail closed).
   */
  static _scanHandoffPayload(
    targetAgent: BaseAgent,
    handoffData: Pick<HandoffData, "reason" | "context">,
    targetMessages: readonly unknown[],
  ): string | null {
    const config = targetAgent.config;
    if (config === null || config === undefined) return null;

    // str() everything: reason/context come from model-generated JSON and are not validated.
    const parts = [
      pyTruthy(handoffData.reason) ? pyStr(handoffData.reason) : "",
      pyTruthy(handoffData.context) ? pyStr(handoffData.context) : "",
    ];
    for (const m of targetMessages) {
      if (isPlainObject(m) && m.role !== "system") {
        parts.push(pyTruthy(m.content) ? pyStr(m.content) : "");
      }
    }
    const payload = parts.filter((p) => p).join("\n");
    if (!payload) return null;

    if (config.injectionDetection) {
      const detected = detectInjectionPatterns(payload);
      if (detected.length > 0) {
        // Detection only; the scanners below are what can refuse.
        logger.warning(
          "Potential prompt injection detected in handoff payload to agent '%s': %s",
          targetAgent.name,
          detected,
        );
      }
    }

    for (const scanner of config.inputScanners ?? []) {
      let isSafe: boolean;
      let reason: string | null;
      try {
        [, isSafe, reason] = scanner(payload);
      } catch (e) {
        const failure = scannerFailureReason(scanner, e);
        logger.error("Handoff input scanner failed — agent=%s: %s", targetAgent.name, failure);
        return failure;
      }
      if (!isSafe) return reason || "blocked";
    }
    return null;
  }

  /** Execute a handoff to another agent; every refusal is a failed HandoffResult. */
  async executeHandoff(
    agent: BaseAgent,
    targetName: string,
    toolCall: unknown,
    messages: Dict[],
    context: RunContext,
    runState: RunState,
  ): Promise<HandoffResult> {
    const fail = (error: string, handoffId: string = generateHandoffId()): HandoffResult =>
      new HandoffResult({
        handoffId,
        fromAgent: agent.name,
        toAgent: targetName,
        success: false,
        error,
      });

    const manager = this._handoffManager;
    if (!manager) {
      const msg =
        `HandoffManager not initialized. Cannot execute handoff ` +
        `from '${agent.name}' to '${targetName}'.`;
      logger.error("%s", msg);
      return fail(msg);
    }
    const executor = this._executor;
    if (!executor) {
      const msg =
        `Executor not set on HandoffExecutor. Call set_executor() before ` +
        `executing handoffs. Handoff from '${agent.name}' to '${targetName}' aborted.`;
      logger.error("%s", msg);
      return fail(msg);
    }

    // Depth before cycle.
    const currentDepth = runState.agentStack.length;
    const maxDepth = manager.maxDepth;
    if (currentDepth >= maxDepth) {
      const msg =
        `Handoff depth limit reached (${currentDepth}/${maxDepth}). ` +
        `Cannot hand off from '${agent.name}' to '${targetName}'.`;
      logger.warning("%s", msg);
      return fail(msg);
    }

    const targetAgent = this.getAgent(targetName);
    if (targetAgent === null) {
      if (agent.getHandoff(targetName)) {
        logger.error(
          "Handoff target '%s' is defined in agent '%s' handoffs but not registered in the agent registry. Register the agent via runner.register_agent() or pass it in agent_registry.",
          targetName,
          agent.name,
        );
        return fail(
          `Target agent '${targetName}' defined but not registered. ` +
            "Use runner.register_agent() to register it.",
        );
      }
      logger.error(
        "Handoff target '%s' not found: no handoff definition on agent '%s' and not in registry.",
        targetName,
        agent.name,
      );
      return fail(`Target agent '${targetName}' not found and handoff not defined`);
    }

    if (manager.detectCycle(runState.agentStack, targetName)) {
      const cyclePath = [...runState.agentStack, targetName].join(" → ");
      logger.warning(
        "Handoff cycle detected: %s → %s. Agent '%s' already in chain: %s",
        agent.name,
        targetName,
        targetName,
        cyclePath,
      );
      return fail(`Handoff cycle detected: ${targetName} already in handoff chain (${cyclePath})`);
    }

    // Data-label handoff gate (F4), on the SOURCE agent's store: a handoff is a policy-domain
    // switch, so a tool denied on the source must not be reachable by handing off.
    const sourceStore = agent.policyStore;
    if (sourceStore !== null && sourceStore !== undefined) {
      const labels = [...context.dataLabels].sort(compareCodePoints);
      const decision = sourceStore.check([agent.name, ...labels], `handoff:${targetName}`);
      if (!decision.allowed) {
        const denial =
          decision.denialMessage ||
          `Handoff to '${targetName}' denied by policy '${decision.policyName || "unknown"}'`;
        logger.warning(
          "Handoff denied by policy — from=%s to=%s labels=%s policy=%s",
          agent.name,
          targetName,
          labels,
          decision.policyName ?? null,
        );
        return fail(denial);
      }
    }

    // Parsed outside the try: non-object JSON arguments crash the run, as in Python.
    const args = parseHandoffArgs(toolCall);
    const reason = Object.hasOwn(args, "reason") ? args.reason : "Handoff requested";
    const additionalContext = Object.hasOwn(args, "context") ? args.context : null;

    if (agent.onHandoff) {
      agent.onHandoff(agent, targetName, { reason, context: additionalContext });
    }

    try {
      const handoffData = await manager.prepareHandoff({
        fromAgent: agent,
        toAgent: targetAgent,
        reason: reason as string,
        messages,
        context: additionalContext as string | null,
        runContext: context,
      });

      runState.pushAgent(targetName);
      runState.handoffChain.push(handoffData.toDict());
      runState.currentAgent = targetName;

      await manager.traceHandoff("start", handoffData, context);

      const targetMessages = manager.buildHandoffMessages(
        handoffData,
        targetAgent,
        context.sessionId,
      ) as Dict[];

      // The target's own input guards (F4): a handoff never passes through prepareMessages.
      const blocked = HandoffExecutor._scanHandoffPayload(targetAgent, handoffData, targetMessages);
      if (blocked !== null) {
        // Unwind the stack push; the chain entry appended above stays (as in Python).
        runState.popAgent();
        runState.currentAgent = agent.name;
        logger.warning(
          "Handoff payload blocked by target's input scanner — from=%s to=%s reason=%s",
          agent.name,
          targetName,
          blocked,
        );
        return fail(`Handoff payload blocked by scanner: ${blocked}`, handoffData.handoffId);
      }

      const targetContext = handoffContext(context, runState);
      logTarget(targetAgent, targetMessages);

      // The recipient runs one level below the runner, so its lifecycle hooks fire here.
      let response: Awaited<ReturnType<HandoffLoopExecutor["executeLoop"]>>;
      try {
        if (targetAgent.onStart) {
          targetAgent.onStart(targetAgent, { context: targetContext, input: reason });
        }
        response = await executor.executeLoop(targetAgent, targetMessages, targetContext, runState);
      } catch (e) {
        logger.error(
          "Failed to execute target agent '%s': %s",
          targetName,
          e,
          logOpts({ excInfo: e }),
        );
        if (targetAgent.onError) {
          targetAgent.onError(targetAgent, e as Error, { context: targetContext });
        }
        const result = fail(pyStr(e), handoffData.handoffId);
        await manager.traceHandoff("end", handoffData, context, result);
        return result;
      }

      // on_end runs OUTSIDE the try above: a raising hook must not be reported as an execution
      // failure (nor fire on_error); it propagates to the outer handler.
      if (targetAgent.onEnd) {
        targetAgent.onEnd(targetAgent, { context: targetContext, response });
      }

      const result = new HandoffResult({
        handoffId: handoffData.handoffId,
        fromAgent: agent.name,
        toAgent: targetName,
        success: true,
        response,
        returnedToParent: false,
      });
      await manager.traceHandoff("end", handoffData, context, result);
      return result;
    } catch (e) {
      logger.error(
        "Handoff from '%s' to '%s' failed: %s",
        agent.name,
        targetName,
        e,
        logOpts({ excInfo: e }),
      );
      return fail(pyStr(e));
    }
  }
}

/**
 * The handoff tool call's arguments. A JSON string is parsed (invalid JSON → `{}`); a non-object
 * result throws `TypeError` like Python's `args.get` AttributeError.
 */
function parseHandoffArgs(toolCall: unknown): Dict {
  const fn = (toolCall as { function?: { arguments?: unknown } } | null)?.function;
  const raw = fn?.arguments === undefined ? "{}" : fn.arguments;
  let args: unknown = raw;
  if (typeof raw === "string") {
    try {
      args = pyJsonLoads(raw);
    } catch {
      args = {};
    }
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError(`'${pyTypeName(args)}' object has no attribute 'get'`);
  }
  return args as Dict;
}

/** The target's context: identity and taint carried over, everything else fresh. */
function handoffContext(context: SourceContext, runState: RunState): RunContext {
  return new RunContext({
    runId: context.runId,
    sessionId: context.sessionId,
    userId: context.userId,
    conversationId: context.conversationId,
    traceId: context.traceId,
    agentStack: [...runState.agentStack],
    maxTurns: Math.max(1, context.maxTurns - runState.turnCount),
    isHandoff: true,
    dataLabels: new Set(context.dataLabels),
    // Shared recorder: the target's steps land in the one decision trace of this run.
    recorder: context.recorder,
    // A forked run's handed-off sub-agents never write long-term memory either.
    disableMemoryWrites: context.disableMemoryWrites,
  });
}

/** Log the target's memory config, prompt (as content) and tool list (bare: system facts). */
function logTarget(targetAgent: BaseAgent, targetMessages: Dict[]): void {
  const mem = targetAgent.memoryConfig;
  if (mem) {
    logger.info(
      "🔍 HANDOFF TARGET MEMORY CONFIG [%s]: search_memories=%s, store_memories=%s, search_scope=%s, store_scope=%s",
      targetAgent.name,
      mem.searchMemories,
      mem.storeMemories,
      mem.searchScope ?? "N/A",
      mem.storeScope ?? "N/A",
    );
  }
  logger.info(
    "===== HANDOFF FINAL PROMPT [%s] =====\n%s\n%s",
    targetAgent.name,
    logContent(formatMessages(targetMessages)),
    "=".repeat(30),
  );
  const tools = targetAgent.getToolsForLlm();
  if (tools.length > 0) {
    logger.info(
      "===== TOOLS [%s] =====\n%s\n========================",
      targetAgent.name,
      formatTools(tools),
    );
  }
}

HandoffExecutor.prototype.executeHandoff = observe({
  name: "execute_handoff",
  captureOutput: true,
  argNames: ["agent", "target_name", "tool_call", "messages", "context", "run_state"],
})(HandoffExecutor.prototype.executeHandoff);
