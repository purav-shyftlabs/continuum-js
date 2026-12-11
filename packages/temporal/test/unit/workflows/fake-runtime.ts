// A WorkflowRuntime without Temporal for driving the workflow state classes in unit tests: activities
// are plain functions, the clock only moves through sleep() and advance(), log lines are captured.
import { printf } from "@shyftlabs/continuum-core";
import type { ActivityOptions } from "@temporalio/workflow";
import type { WorkflowRuntime } from "../../../src/index.js";

export class FakeCancellation extends Error {}

export interface ActivityCall {
  name: string;
  arg: Record<string, unknown>;
  options: ActivityOptions;
}

export type Activity = (arg: Record<string, unknown>) => unknown;

export interface FakeRuntime extends WorkflowRuntime {
  calls: ActivityCall[];
  logs: string[];
  sleeps: number[];
  /** Move the clock: pending conditions past their deadline resolve false. */
  advance(ms: number): void;
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Let the workflow run until it blocks on a condition (or finishes). */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await tick();
}

export function fakeRuntime(activities: Record<string, Activity> = {}): FakeRuntime {
  let clock = 0;
  let uuids = 0;
  const rt: FakeRuntime = {
    calls: [],
    logs: [],
    sleeps: [],
    advance: (ms) => {
      clock += ms;
    },
    async executeActivity(name, arg, options) {
      rt.calls.push({ name, arg: arg as Record<string, unknown>, options });
      const fn = activities[name];
      if (!fn) throw new Error(`no fake activity ${name}`);
      return fn(arg as Record<string, unknown>);
    },
    async condition(fn, timeoutMs) {
      const deadline = clock + timeoutMs;
      for (;;) {
        if (fn()) return true;
        if (clock >= deadline) return false;
        await tick();
      }
    },
    async sleep(ms) {
      rt.sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    uuid4: () => {
      uuids += 1;
      return `${uuids.toString(16).padStart(8, "0")}-aaaa-4bbb-8ccc-dddddddddddd`;
    },
    workflowId: () => "wf-1",
    isCancellation: (e) => e instanceof FakeCancellation,
    logger: { warning: (msg, ...args) => rt.logs.push(printf(msg, args)) },
  };
  return rt;
}

/** A `run_agent_activity` result with every field present. */
export function agentResult(
  content: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    content,
    status: "success",
    structured_output: null,
    usage: {},
    agents_used: [],
    error: null,
    ...extra,
  };
}
