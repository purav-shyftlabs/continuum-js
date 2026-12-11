// The Temporal calls the workflows make, behind one interface. The pure state classes take a
// WorkflowRuntime, so unit tests drive the whole workflow logic without a Temporal server; the
// workflow functions pass `temporalRuntime()`. Bundle-safe: @temporalio/workflow and core compat only.
import { printf } from "@shyftlabs/continuum-core";
import {
  type ActivityOptions,
  isCancellation,
  log,
  proxyActivities,
  condition as wfCondition,
  sleep as wfSleep,
  uuid4 as wfUuid4,
  workflowInfo,
} from "@temporalio/workflow";

/** printf-style logger (`%s`, `%d`), like the Python logger the workflows call. */
export interface WorkflowLogger {
  warning(msg: string, ...args: unknown[]): void;
}

/** The workflow APIs the Continuum workflows use. */
export interface WorkflowRuntime {
  /** `workflow.execute_activity(name, arg, ...)`. */
  executeActivity(name: string, arg: unknown, options: ActivityOptions): Promise<unknown>;
  /** `workflow.wait_condition(fn, timeout)`; resolves false on timeout instead of raising. */
  condition(fn: () => boolean, timeoutMs: number): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  /** `workflow.now()` in epoch ms. */
  now(): number;
  /** `workflow.uuid4()` (deterministic in a workflow). */
  uuid4(): string;
  /** `workflow.info().workflow_id`, or "" outside a workflow. */
  workflowId(): string;
  /** True for Temporal cancellation, which a workflow `catch` must rethrow. */
  isCancellation(err: unknown): boolean;
  logger: WorkflowLogger;
}

/** `uuid4().hex[:12]`. */
export const hex12 = (rt: Pick<WorkflowRuntime, "uuid4">): string =>
  rt.uuid4().replaceAll("-", "").slice(0, 12);

/** Python `str(e)` of a caught error. */
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const missing = (what: string) => (): never => {
  throw new Error(`${what} needs a workflow runtime`);
};

/** Defaults for a state class used without Temporal: only the handlers work. */
export const NO_RUNTIME: WorkflowRuntime = {
  executeActivity: missing("executeActivity"),
  condition: missing("condition"),
  sleep: missing("sleep"),
  now: missing("now"),
  uuid4: missing("uuid4"),
  workflowId: () => "",
  isCancellation: () => false,
  logger: { warning: (msg, ...args) => console.warn(msg, ...args) },
};

/** The runtime backed by `@temporalio/workflow`; call only inside a workflow function. */
export function temporalRuntime(): WorkflowRuntime {
  return {
    // A fresh proxy per call: options vary per step, and proxies are cheap and deterministic.
    executeActivity: (name, arg, options) => {
      const acts = proxyActivities<Record<string, (a: unknown) => Promise<unknown>>>(options);
      return (acts[name] as (a: unknown) => Promise<unknown>)(arg);
    },
    condition: (fn, ms) => wfCondition(fn, ms),
    sleep: (ms) => wfSleep(ms),
    now: () => Date.now(),
    uuid4: wfUuid4,
    workflowId: () => {
      try {
        return workflowInfo().workflowId;
      } catch {
        return "";
      }
    },
    isCancellation,
    logger: { warning: (msg, ...args) => log.warn(printf(msg, args)) },
  };
}
