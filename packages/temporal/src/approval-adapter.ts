// Port of continuum/temporal/approval_adapter.py: reach a Temporal reviewer from inside a tool call
// (security finding F7).
//
// Under Temporal the tool call runs inside an ACTIVITY, which cannot touch workflow state: signals
// and queries are the only doors. The handler signals `request_tool_approval` to register the
// request, then polls `get_approval_decision` until someone answers, heartbeating so Temporal does
// not kill the activity mid-wait. The answer arrives through the workflow's `submit_approval`
// signal, checked by the same `isAuthorized` as a planned approval step.
//
// An unreachable workflow degrades to DEFERRED, never approved and never denied: the action did
// not happen and can be asked again. There is no timeout here: the gate's `approval_timeout`
// aborts the signal and denies, and a second clock would be a second answer to the same question.
import { compareCodePoints, getLogger, pyJsonDumps, pyStr } from "@shyftlabs/continuum-core";
import {
  ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
} from "@shyftlabs/continuum-tools";
import { Context } from "@temporalio/activity";
import { getTemporalClient } from "./client.js";

const logger = getLogger("continuum.temporal.approval_adapter");

const DEFAULT_POLL_INTERVAL = 2.0;

/** The two calls the handler makes on a workflow handle (a `@temporalio/client` WorkflowHandle). */
export interface ApprovalWorkflowHandle {
  signal(name: string, arg: unknown): Promise<unknown>;
  query(name: string, arg: string): Promise<unknown>;
}

/** Something that resolves a workflow handle by id (the global `TemporalClient`). */
export interface ApprovalWorkflowClient {
  getWorkflowHandle(workflowId: string): Promise<ApprovalWorkflowHandle>;
}

/** Tell Temporal the activity is alive. A no-op outside one. */
function heartbeat(message: string): void {
  try {
    Context.current().heartbeat(message);
  } catch {
    // Not in an activity: waiting is still correct; only the liveness signal is unavailable.
  }
}

/**
 * Module seams the handlers call through, so tests can `vi.spyOn(internals, ...)` (Python tests
 * monkeypatch `_activity_workflow_id` and `_temporal_client`).
 */
export const internals: {
  heartbeat: (message: string) => void;
  activityWorkflowId: () => string | null;
  temporalClient: () => ApprovalWorkflowClient;
} = {
  heartbeat,
  /** The workflow this activity belongs to, or null outside an activity. */
  activityWorkflowId(): string | null {
    try {
      const id = Context.current().info.workflowExecution?.workflowId;
      return id == null ? null : String(id);
    } catch {
      return null;
    }
  },
  temporalClient: (): ApprovalWorkflowClient =>
    getTemporalClient() as unknown as ApprovalWorkflowClient,
};

const errName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** Wait `seconds`, rejecting with the abort reason if `signal` aborts first. */
function sleep(seconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, seconds * 1000);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Options of {@link temporalToolApproval}. */
export interface TemporalToolApprovalOptions {
  approvers?: string[] | null;
  /** Seconds between decision queries (default 2.0). */
  pollInterval?: number;
}

/**
 * A handler that finds its own workflow at call time: the id from the activity context, the handle
 * from the global Temporal client. Outside an activity it DEFERS: not approves (the action would
 * proceed unreviewed), not denies (nobody refused it).
 */
export function temporalToolApproval(
  options: TemporalToolApprovalOptions = {},
): ToolApprovalHandler {
  return async (request, signal) => {
    const workflowId = internals.activityWorkflowId();
    if (workflowId === null) {
      logger.error(
        "temporal_tool_approval is configured but this run is not inside a Temporal activity, so no workflow can be asked — deferring '%s'",
        request.toolName,
      );
      return new ToolApprovalDecision({
        approved: false,
        deferred: true,
        reason:
          "This run is not inside a Temporal activity, so no reviewer could be reached. Use an in-process approval handler here.",
      });
    }

    let handle: ApprovalWorkflowHandle;
    try {
      handle = await internals.temporalClient().getWorkflowHandle(workflowId);
    } catch (e) {
      logger.error(
        "Could not reach the Temporal workflow %s (%s: %s) — deferring",
        workflowId,
        errName(e),
        pyStr(e),
      );
      return new ToolApprovalDecision({
        approved: false,
        deferred: true,
        reason: `The approval workflow could not be reached (${pyStr(e)}). If this says 'Not connected', the GLOBAL Temporal client needs connecting — a worker's own client is a different one: await getTemporalClient().connect(host).`,
      });
    }

    return temporalApprovalHandler(handle, options)(request, signal);
  };
}

/** Options of {@link temporalApprovalHandler}. */
export interface TemporalApprovalHandlerOptions extends TemporalToolApprovalOptions {
  /** Liveness callback called before each poll (default: the activity heartbeat). */
  heartbeat?: (message: string) => void;
}

/**
 * Build a handler that asks a Temporal workflow's reviewers. `workflowHandle` is the handle of the
 * workflow running this agent. `approvers` is the allow-list (empty: anyone may decide), enforced
 * workflow-side by `isAuthorized`.
 */
export function temporalApprovalHandler(
  workflowHandle: ApprovalWorkflowHandle | null | undefined,
  options: TemporalApprovalHandlerOptions = {},
): ToolApprovalHandler {
  if (workflowHandle == null) {
    // A handler that silently does nothing is the failure this finding is about.
    throw new TypeError(
      "temporal_approval_handler needs a workflow handle to signal. Pass client.get_workflow_handle(workflow_id) for the workflow running this agent.",
    );
  }
  const handle = workflowHandle;
  const allowList = [...(options.approvers ?? [])];
  const pollInterval = options.pollInterval ?? DEFAULT_POLL_INTERVAL;
  const beat = options.heartbeat ?? ((m: string) => internals.heartbeat(m));

  return async (request: ToolApprovalRequest, signal?: AbortSignal) => {
    const requestId = `tool-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const args = pyJsonDumps(request.arguments, { sortKeys: true, default: String });

    try {
      await handle.signal("request_tool_approval", {
        request_id: requestId,
        description: request.toolName,
        // The ARGUMENTS: a reviewer shown only a tool name is approving the name.
        context: args,
        approvers: allowList,
        data_labels: [...request.dataLabels].sort(compareCodePoints),
      });
    } catch (e) {
      logger.error(
        "Could not register tool approval with the workflow (%s: %s) — deferring",
        errName(e),
        pyStr(e),
      );
      return new ToolApprovalDecision({
        approved: false,
        deferred: true,
        reason: `The approval workflow could not be reached (${pyStr(e)}).`,
      });
    }

    // Poll until answered; the gate's approval_timeout aborts `signal`, which must propagate.
    while (true) {
      if (signal?.aborted) throw signal.reason;
      beat(`awaiting approval for ${request.toolName}`);
      let result: Record<string, unknown>;
      try {
        result = ((await handle.query("get_approval_decision", requestId)) ?? {}) as Record<
          string,
          unknown
        >;
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        logger.error(
          "Lost contact with the approval workflow (%s: %s) — deferring",
          errName(e),
          pyStr(e),
        );
        return new ToolApprovalDecision({
          approved: false,
          deferred: true,
          reason: `Lost contact with the approval workflow (${pyStr(e)}).`,
        });
      }

      const status = result.status;
      const reviewer = (result.decided_by as string | null | undefined) ?? null;
      if (status === "approved") return new ToolApprovalDecision({ approved: true, reviewer });
      if (status === "rejected") {
        return new ToolApprovalDecision({
          approved: false,
          reviewer,
          reason:
            (result.reason as string | null | undefined) || "A reviewer declined this action.",
        });
      }
      if (status === "unknown") {
        // The workflow never saw the request: a lost signal, or a restarted workflow.
        logger.error("The workflow does not know approval request %s — deferring", requestId);
        return new ToolApprovalDecision({
          approved: false,
          deferred: true,
          reason: "The approval request did not reach a reviewer.",
        });
      }
      // parity: anything else, including "escalated", keeps polling (spec 07 §4 item 22d).
      await sleep(pollInterval, signal);
    }
  };
}
