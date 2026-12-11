// TS-only helper shared by ParallelAgent and ScatterAgent: Python's per-branch
// `asyncio.create_task` + `asyncio.wait(timeout=..., return_when=ALL_COMPLETED)` + `task.cancel()`
// (spec 02 §4.1). Promises cannot be cancelled, so a branch still running at the timeout gets its
// AbortSignal fired and its recorder closed, and is never awaited again.
import type { TraceRecorder } from "@shyftlabs/continuum-trace";
import type { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { pyError } from "../utils/py-compat.js";
import { branchRecorderContext } from "./forkable.js";

/** How one branch ended: its response, its error, or still pending at the timeout. */
export type BranchOutcome =
  | { done: true; value: AgentResponse }
  | { done: true; error: unknown }
  | { done: false };

/** One started branch: its isolated recorder (null when tracing is off) and its outcome. */
export interface Branch {
  recorder: TraceRecorder | null;
  outcome: BranchOutcome;
}

/**
 * Start `count` branches concurrently, each on an isolated context (`branchRecorderContext`) with
 * its own AbortSignal, and wait for all of them or `timeout` seconds (`null`: no limit). Branches
 * still pending at the timeout are aborted and their recorders closed, so late steps never reach
 * the parent trace.
 */
export async function runBranches(
  context: RunContext,
  count: number,
  timeout: number | null,
  start: (index: number, branchContext: RunContext) => Promise<AgentResponse>,
): Promise<Branch[]> {
  const branches: Branch[] = [];
  const controllers: AbortController[] = [];
  const settled: Promise<void>[] = [];
  for (let i = 0; i < count; i++) {
    const [branchCtx, recorder] = branchRecorderContext(context, { index: i });
    const controller = new AbortController();
    branchCtx.abortSignal = context.abortSignal
      ? AbortSignal.any([context.abortSignal, controller.signal])
      : controller.signal;
    const branch: Branch = { recorder, outcome: { done: false } };
    branches.push(branch);
    controllers.push(controller);
    // Settling never rejects, so an abandoned branch cannot cause an unhandled rejection.
    settled.push(
      start(i, branchCtx).then(
        (value) => {
          branch.outcome = { done: true, value };
        },
        (error: unknown) => {
          branch.outcome = { done: true, error };
        },
      ),
    );
  }

  const all = Promise.all(settled);
  if (timeout === null) {
    await all;
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeout * 1000);
    });
    try {
      await Promise.race([all, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  branches.forEach((b, i) => {
    if (b.outcome.done) return;
    if (b.recorder !== null) b.recorder.closed = true;
    controllers[i]?.abort(pyError("TimeoutError", "Task timed out"));
  });
  return branches;
}
