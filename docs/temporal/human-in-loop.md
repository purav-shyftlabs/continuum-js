# Temporal — Human-in-the-Loop Approvals

Approval gates pause a workflow until a human submits an
`ApprovalDecision`. The framework provides a high-level
`HumanInLoopManager` so you don't have to wrangle signals manually.

```ts
import {
  HumanInLoopManager, ApprovalNotificationConfig,
  ApprovalRequest, ApprovalDecision,
} from "shyftlabs-continuum-ts/temporal";
```

The semantics are the same as Python's: the same signal and query names, the same payloads and the
same authorization rule, so a Python dashboard can approve a step of a workflow a TS worker runs.

---

## 1 · The flow

```
workflow ──▶ ApprovalStep
              │
              ├─▶ send_notification_activity ──▶ your handler (Slack/email/UI/…)
              │
              ▼
       condition (with timeout)
              │
   external caller ──▶ HumanInLoopManager.approve(...)
                          │
                          └─▶ submit_approval signal ──▶ ApprovalDecision validated
                                                          │
                          ┌───────────────────────────────┘
                          ▼
              workflow resumes / rejects / times out
```

---

## 2 · Wire up notifications

The notification handler is responsible for **alerting a human** that
an approval is pending. You set it on the agent registry **in the worker process**:

```ts
import { getAgentRegistry, type NotificationParams } from "shyftlabs-continuum-ts/temporal";

declare const slack: { post(message: Record<string, unknown>): Promise<void> };

async function notifySlack(params: NotificationParams): Promise<void> {
  if (params.type === "approval_required") {
    const body = params.payload;               // {request_id, workflow_id, description, context, ...}
    await slack.post({
      channel: "#approvals",
      text: `Approve workflow ${body.workflow_id}: ${body.description}`,
      attachments: [
        {
          actions: [
            { type: "button", text: "Open", url: `https://yourapp/approvals/${body.request_id}` },
          ],
        },
      ],
    });
  }
}

getAgentRegistry().setNotificationHandler(notifySlack);
```

If no handler is registered, the activity logs a warning and the
workflow proceeds to wait — handy for tests, but in production wire one
up. The notification activity runs with Temporal's default retry policy (no attempt limit, as in
Python), so a handler that keeps throwing is retried, and the wait for a decision starts only once
the notification activity finishes. Catch your own transient errors in the handler.

---

## 3 · Use `HumanInLoopManager`

```ts
import {
  type ApprovalRequest,
  ApprovalNotificationConfig,
  getTemporalClient,
  HumanInLoopManager,
} from "shyftlabs-continuum-ts/temporal";

declare function notifyOncall(request: ApprovalRequest): Promise<void>;

const client = getTemporalClient();
await client.connect();

const config = new ApprovalNotificationConfig({
  handler: null,                               // accepted; not read (Python parity)
  webhookUrl: null,                            // reserved
  timeoutSeconds: 86400,                       // 1 day
  escalationTimeout: 7200,                     // 2 hours before escalation
  escalationHandler: notifyOncall,             // async handler, called by escalate()
  autoApproveConditions: [],                   // accepted; not read (see §6)
});
const hlm = new HumanInLoopManager(client, config);
```

> **TS difference.** `ApprovalNotificationConfig` takes camelCase constructor fields. The payload
> models it passes to your handlers (`ApprovalRequest`, `ApprovalDecision`) keep their snake_case
> wire fields.

### Caller-side API

| Method | Behaviour |
|---|---|
| `await hlm.approve(workflowId, requestId, decidedBy, reason = "")` | Submit `decision: "approved"` |
| `await hlm.reject(workflowId, requestId, decidedBy, reason = "")` | Submit `decision: "rejected"` |
| `await hlm.escalate(workflowId, requestId, escalateTo)` | Call `escalationHandler` with the pending request, then signal `decision: "escalated"` |
| `await hlm.submitDecision(workflowId, decision)` | Low-level; the three above wrap it |
| `await hlm.getPendingApprovals(workflowId)` | Query the workflow for pending requests |
| `await hlm.getWorkflowStatus(workflowId)` | Status, current step, completed steps |

### `ApprovalRequest`

```ts nocheck
ApprovalRequest {
  request_id: string,
  workflow_id: string,
  step_index: number,
  description: string,
  context: string | null = null,               // last step's output
  approvers: string[] = [],
  timeout: number = 86400,
  created_at: string,                          // ISO datetime, Python isoformat
}
```

### `ApprovalDecision`

```ts nocheck
ApprovalDecision {
  request_id: string,
  decision: string,                            // "approved" | "rejected" | "escalated"
  decided_by: string,
  reason: string | null = null,
  decided_at: string,                          // ISO datetime, Python isoformat
}
```

The workflow's `submit_approval(decision)` signal validates that
`decision.request_id` matches a pending request before applying it.

---

## 4 · End-to-end example

### A) The workflow steps

```ts
import { getTemporalClient, WorkflowInput } from "shyftlabs-continuum-ts/temporal";

const client = getTemporalClient();
await client.connect();

const inputData = WorkflowInput.parse({
  steps: [
    { type: "agent", agent_name: "draft" },
    { type: "approval", description: "Review draft before publishing.", approvers: ["alice"], timeout: 86400 },
    { type: "agent", agent_name: "publish" },
  ],
  initial_input: "Topic: Q4 results",
});
const handle = await client.runAgentWorkflow(inputData, { id: "q4-001" });
```

### B) The notification handler

```ts
import { getAgentRegistry, type NotificationParams } from "shyftlabs-continuum-ts/temporal";

declare function sendEmail(message: { to: string; subject: string; body: string }): Promise<void>;

async function handler(params: NotificationParams): Promise<void> {
  const body = params.payload;
  if (params.type === "approval_required") {
    await sendEmail({
      to: "alice@example.com",
      subject: `Approve ${body.workflow_id}`,
      body:
        `Description: ${body.description}\n` +
        `Context:\n${body.context}\n\n` +
        `Approve: https://app/api/approve/${body.workflow_id}/${body.request_id}\n` +
        `Reject:  https://app/api/reject/${body.workflow_id}/${body.request_id}\n`,
    });
  }
}

getAgentRegistry().setNotificationHandler(handler);
```

### C) The approve / reject endpoints

Any HTTP framework works; this uses the standard `Request` / `Response` types:

```ts
import { getTemporalClient, HumanInLoopManager } from "shyftlabs-continuum-ts/temporal";

const hlm = new HumanInLoopManager(getTemporalClient());

export async function approveEndpoint(req: Request, workflowId: string, requestId: string): Promise<Response> {
  const { decided_by } = (await req.json()) as { decided_by: string };
  await hlm.approve(workflowId, requestId, decided_by);
  return Response.json({ ok: true });
}

export async function rejectEndpoint(req: Request, workflowId: string, requestId: string): Promise<Response> {
  const { decided_by, reason } = (await req.json()) as { decided_by: string; reason: string };
  await hlm.reject(workflowId, requestId, decided_by, reason);
  return Response.json({ ok: true });
}
```

### D) Polling pending approvals (e.g. dashboard)

```ts
import { getTemporalClient, HumanInLoopManager } from "shyftlabs-continuum-ts/temporal";

const hlm = new HumanInLoopManager(getTemporalClient());

const status = await hlm.getWorkflowStatus("q4-001");
// {status: "waiting_for_approval", current_step_index: 1, total_steps: 3, completed_steps: 1, ...}

const pending = await hlm.getPendingApprovals("q4-001");
// [{request_id: "...", description: "Review draft before publishing.", ...}]
```

---

## 5 · Behaviour reference

| Scenario | Workflow result |
|---|---|
| Approver submits `approved` before timeout | Continues with the next step |
| Approver submits `rejected` | Workflow returns `WorkflowResult{status: "rejected", content: <last output>, step_results, approval_decisions: [..., <the rejection>]}`. `error` is `null`; the rejection reason is on `approval_decisions.at(-1).reason` |
| An authorized `escalated` decision arrives | `escalate()` has already called `escalationHandler`; the workflow records the decision and, because it is not `approved`, returns `status: "rejected"` |
| Non-approver submits any decision (`decided_by ∉ approvers`) | Ignored and recorded; the step stays pending until an authorized approver decides or the timeout fires |
| No decision before the step's `timeout` | Workflow returns `WorkflowResult{status: "timed_out", content: <last output>, step_results, approval_decisions}`. `error` is `null` |
| A `cancel_workflow` signal arrives while waiting | Workflow returns `status: "rejected"` (Python parity) |
| Caller calls `client.cancelWorkflow(...)` (Temporal-level cancel) | The cancellation propagates: `handle.result()` rejects with a `WorkflowFailedError` whose cause is a `CancelledFailure` |

The Python 2.1.0 page says an `escalated` decision keeps the step waiting and that a Temporal-level
cancel returns `status: "cancelled"`. Both SDKs actually behave as the table above says; the TS port
keeps that behaviour.

**Authorization (`decided_by ∈ approvers`).** When `approvers` is non-empty, a
decision is honored only if its `decided_by` is in the list — this gates **both
approvals and rejections**, so an outsider can neither approve nor reject. An
unauthorized decision is recorded (queryable as `unauthorized_attempts` in `get_status`) and
ignored; the step stays paused until a listed
approver resolves it or the timeout fires. An **empty `approvers`** list means
anyone may decide (backward-compatible default). `escalated` decisions are
exempt from the list. `isAuthorized(step, decision)` is exported and is the exact check the
workflow applies.

---

## 6 · Auto-approval

`ApprovalNotificationConfig.autoApproveConditions` accepts a list of
predicates `(request: ApprovalRequest) => boolean`, as Python's `auto_approve_conditions` does.
Neither SDK reads the list in 2.1.0: setting it approves nothing. The Python page describes
worker-side auto-approval; that is not implemented in either language.

To approve some requests without a person, decide in your notification handler and call
`hlm.approve(...)` with a service identity listed in the step's `approvers`:

```ts
import { getAgentRegistry, getTemporalClient, HumanInLoopManager } from "shyftlabs-continuum-ts/temporal";

const hlm = new HumanInLoopManager(getTemporalClient());

getAgentRegistry().setNotificationHandler(async (params) => {
  const p = params.payload as { workflow_id: string; request_id: string; description: string };
  if (params.type === "approval_required" && p.description.includes("<small refund>")) {
    await hlm.approve(p.workflow_id, p.request_id, "auto-approver", "small refund");
  }
});
```

Use sparingly — auto-approvals defeat the point of an approval gate. The global client must be
connected in the worker process for this to work (§9).

---

## 7 · Exceptions

```ts
import { ApprovalTimeoutError, WorkflowCancelledError } from "shyftlabs-continuum-ts/temporal";

new ApprovalTimeoutError("approval timed out", { requestId: "r-1", timeoutSeconds: 86400 });
new WorkflowCancelledError("workflow cancelled", { workflowId: "q4-001" });
```

`ApprovalTimeoutError(message, { requestId, timeoutSeconds, ... })` carries those fields in its
`context` object as `request_id` and `timeout_seconds`. `WorkflowCancelledError(message,
{ workflowId, ... })` likewise carries `workflow_id`.

---

## 8 · Tips

- **Encode the URL in the notification.** Approvers click a link →
  your endpoint calls `hlm.approve()` → workflow resumes. No polling
  needed.
- **Make the endpoint idempotent.** A decision for a request that is no longer pending is
  ignored, so a duplicate click is a no-op once a decision is recorded.
- **Use queries for dashboards.** `getWorkflowStatus()` and
  `getPendingApprovals()` are cheap and don't replay the workflow.
- **Reasonable timeouts.** Default is 24h. Longer for human-driven
  flows; shorter for time-sensitive ones.


## 9 · Ad-hoc tool approvals

Everything above is an **`ApprovalStep`** — an approval the workflow *planned*.
A second kind exists: an agent proposes a tool call mid-run, and a person has to
see it before it happens. That one is not in the step list, because nothing knew
it was coming.

```ts
import { AgentConfig } from "shyftlabs-continuum-ts";
import { temporalToolApproval } from "shyftlabs-continuum-ts/temporal";

new AgentConfig({
  toolApproval: ["*transfer_funds"],         // which tools need a person
  approvalHandler: temporalToolApproval(),   // finds its own workflow
  approvalTimeout: 600.0,
});
```

`temporalToolApproval()` needs no workflow argument because an agent is built long
before any workflow exists. It resolves one per call: the workflow id from
the activity context (`Context.current().info`), the handle from the **global** Temporal client.
Options: `approvers` (the allow-list) and `pollInterval` (seconds between decision queries,
default 2.0).

### One reviewer, not two

The request is registered with a `request_tool_approval` signal and lands on the
**same pending-approvals list** an `ApprovalStep` uses, so
`getPendingApprovals()` and your existing reviewer UI see it unchanged. The
answer comes back through the **same `submit_approval` signal**, validated by the
**same `isAuthorized`** allow-list check.

A tool approval is not a second, weaker door into the same workflow.

```ts
import { getTemporalClient, HumanInLoopManager } from "shyftlabs-continuum-ts/temporal";

declare const workflowId: string, requestId: string;
const hlm = new HumanInLoopManager(getTemporalClient());

// identical to answering a planned step
await hlm.approve(workflowId, requestId, "alice");
```

### What it buys, precisely

The whole agent turn is one activity (`run_agent_activity` calls
`runner.run()`), so the workflow cannot pause *between* the agent's own steps.
What this gives is that the activity **blocks in place** and resumes: work done
before the gate is not repeated and the user does not have to ask again.

It does **not** survive a worker restart. A retried activity starts from the
beginning, with a fresh `request_id`, so the reviewer's pending prompt refers to
a turn that no longer exists. For a reviewer who may outlast a deploy, a
refuse-and-resume handler (one that returns `deferred: true`) is the honest
answer, because it holds nothing open at all.

### Every failure defers

An unreachable workflow, a query that fails mid-wait, or a `request_id` the
workflow does not recognise all return **deferred**, never denied and never
approved. Temporal being down is not a reviewer saying no, and `unknown` is a
distinct status from `pending` precisely so silence cannot read as permission.
When the gate's `approvalTimeout` fires, the agent aborts the wait through the handler's
`AbortSignal` and denies.

> **The global client must be connected.** `temporalToolApproval()` resolves
> its handle through the **global** client; a worker opens its **own** connection, and
> they are different objects. A setup that looks entirely correct — worker up,
> activities running — will defer every approval with *"Not connected to
> Temporal server"* until you call:
>
> ```ts
> import { getTemporalClient } from "shyftlabs-continuum-ts/temporal";
>
> await getTemporalClient().connect("localhost:7233");
> ```

The Python repo has a runnable end-to-end driver (`playground/data-label-clinic/approval_temporal.py`,
walkthrough AP6 in `playground/data-label-clinic/docs/F7-approval.md`); its TS port arrives with the
playground.

---

## Gotchas

- **Escalation ends the step.** `escalate()` notifies the escalation handler and then signals an
  `escalated` decision, which the workflow treats as not approved (§5). To hand a request to someone
  else and keep waiting, notify them yourself and let them call `approve` or `reject`.
- **`autoApproveConditions` does nothing** (§6), in both SDKs.
- **`escalate()` needs a planned step.** It validates the pending entry as an `ApprovalRequest`; an
  ad-hoc tool approval has no `step_index`, so escalating one throws.
- **Two clients in one worker process.** The worker's connection does not connect the global
  `getTemporalClient()`; tool approvals and handler-side `hlm.approve` calls need it connected.
