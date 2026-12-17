# Temporal — Workflow Patterns

The Temporal integration ships **one general workflow** (`AgentWorkflow`)
that interprets a declarative step list, plus three convenience
workflows for common shapes.

```ts
import {
  AgentWorkflow, SequentialAgentWorkflow,
  ParallelAgentWorkflow, LoopAgentWorkflow,
  AgentStep, ApprovalStep, ParallelStep, ConditionalStep, WaitStep,
  WorkflowInput, WorkflowResult, parseStep,
  AgentActivityParams, AgentActivityResult,
  NotificationParams,
  ApprovalRequest, ApprovalDecision,
  StepType,
  SequentialWorkflowInput, ParallelWorkflowInput, LoopWorkflowInput,
} from "shyftlabs-continuum-ts/temporal";
```

> **TS difference.** A TS workflow is an exported async function, not a class: the workflow type
> name is the export name (`"AgentWorkflow"`, `"SequentialAgentWorkflow"`, ...), identical to the
> Python class names, so a Python client can start a workflow hosted by a TS worker and the reverse
> (see [`../interop.md`](../interop.md)). Payloads are byte-compatible: the same `json/plain` JSON
> with snake_case keys and every default filled in (checked by the `temporal/*` conformance cases).

---

## 1 · `AgentWorkflow` (general purpose)

Python decorates it with `@workflow.defn(sandboxed=False)`; the TS function runs in the normal
workflow sandbox. It takes a `WorkflowInput` and runs each step in order.

### Step types

| `type` | Schema | Purpose |
|---|---|---|
| `"agent"` | `AgentStep` | Run one registered agent |
| `"approval"` | `ApprovalStep` | Pause for human approval |
| `"parallel"` | `ParallelStep` | Run multiple agents concurrently, merge results |
| `"conditional"` | `ConditionalStep` | Branch on the output of a condition agent |
| `"wait"` | `WaitStep` | Sleep for a duration (1 s – 7 days) |

### Step schemas

```ts nocheck
AgentStep {
  type: "agent",
  agent_name: string,                      // required
  input: string | null = null,             // default: pass the previous step's output
  timeout: number = 300,
  retries: number = 3,
  metadata: Record<string, unknown> = {},
}

ApprovalStep {
  type: "approval",
  description: string,                     // required
  approvers: string[] = [],
  timeout: number = 86400,                 // 24h default
  auto_approve_if: string | null = null,   // reserved
}

ParallelStep {
  type: "parallel",
  agents: AgentStep[],                     // one AgentStep per branch
  merge_strategy: string = "concatenate",  // "concatenate" | "first_success" | "structured"
}

ConditionalStep {
  type: "conditional",
  condition_agent: string,                 // agent that returns true/false
  condition_input: string | null = null,   // explicit input for the condition agent; default: last step's output
  if_true: Record<string, unknown>[] = [], // nested steps
  if_false: Record<string, unknown>[] = [],
  timeout: number = 300,
  retries: number = 3,
  metadata: Record<string, unknown> = {},
}

WaitStep {
  type: "wait",
  duration_seconds: number,                // 1 ≤ x ≤ 604800 (7 days)
}
```

`parseStep(data)` converts a plain object to the matching step; it
throws `Error("Unknown step type: <type>")` for an unknown `type` (Python: `ValueError`) and a
`ZodError` for a bad field. The workflow validates *all* steps upfront before running anything.

### Signals

| Signal | Purpose |
|---|---|
| `submit_approval(decision: ApprovalDecision)` | Human submits approval/rejection/escalation |
| `request_tool_approval(info)` | An activity registers an ad-hoc tool approval ([`human-in-loop.md`](human-in-loop.md) §9) |
| `cancel_workflow()` | Cancel the run |
| `inject_input(data)` | Inject data mid-workflow (stored; no built-in step reads it) |

### Queries

| Query | Returns |
|---|---|
| `get_status()` | `{status, current_step_index, total_steps, completed_steps, cancelled, unauthorized_attempts}` |
| `get_pending_approvals()` | `Record<string, unknown>[]` — each with `request_id`, `description`, `context` |
| `get_approval_decision(request_id)` | the decision for one request, or a `pending` / `unknown` status |

The names are exported as typed definitions for your own code: `submitApprovalSignal`,
`cancelWorkflowSignal`, `injectInputSignal`, `requestToolApprovalSignal`, `getStatusQuery`,
`getPendingApprovalsQuery`, `getApprovalDecisionQuery`.

### `WorkflowResult`

```ts nocheck
WorkflowResult {
  status: string,                          // "completed" | "rejected" | "timed_out" | "failed" | "cancelled"
  content: string | null = null,           // final output
  step_results: AgentActivityResult[] = [],
  approval_decisions: ApprovalDecision[] = [],
  error: string | null = null,
}
```

### Example

```ts
import { getTemporalClient, WorkflowInput, WorkflowResult } from "shyftlabs-continuum-ts/temporal";

const client = getTemporalClient();
await client.connect();

const inputData = WorkflowInput.parse({
  steps: [
    { type: "agent", agent_name: "drafter" },
    { type: "approval", description: "Review draft before publishing", approvers: ["alice"] },
    {
      type: "parallel",
      agents: [{ type: "agent", agent_name: "seo" }, { type: "agent", agent_name: "legal" }],
      merge_strategy: "structured",
    },
    { type: "agent", agent_name: "publisher" },
  ],
  initial_input: "Write a blog post about durable execution.",
});
const handle = await client.runAgentWorkflow(inputData, { id: "post-001" });
const result = WorkflowResult.parse(await handle.result());
```

### Retry policy (per agent activity)

```ts nocheck
retry: {
  maximumAttempts: step.retries,           // default 3
  initialInterval: "1s",
  backoffCoefficient: 2.0,
  maximumInterval: "60s",
}
```

Activities also use `heartbeatTimeout: "60s"`; `run_agent_activity` heartbeats when it starts and
then every `HEARTBEAT_INTERVAL` (15) seconds, so long-running agents don't get evicted.

### Parallel merge strategies

| Strategy | Behaviour |
|---|---|
| `"concatenate"` *(default)* | `"\n\n".join(results)` |
| `"first_success"` | Return the first non-error result |
| `"structured"` | JSON object keyed by agent name |

`ParallelAgentWorkflow` (§3) differs in two places, as in Python: `"structured"` gives a Python dict
repr (`{'seo': '...'}`) rather than JSON, and `"first_success"` with no success gives `""`.
`mergeParallelResults` (for `AgentWorkflow`) and `mergeAgentOutputs` (for `ParallelAgentWorkflow`)
are exported, so you can check a merge offline.

### Conditional truthiness

`condition_agent`'s output is matched case-insensitively against:

```
true / yes / 1 / approved / continue
```

…to take the `if_true` branch. Anything else takes `if_false`. The list is exported as
`TRUTHY_CONDITIONS`, and `takesTrueBranch(output)` applies it.

---

## 2 · `SequentialAgentWorkflow`

Convenience workflow: run a list of agents in sequence, optionally with
approval gates between steps.

```ts
import { getTemporalClient, SequentialWorkflowInput } from "shyftlabs-continuum-ts/temporal";

const client = getTemporalClient();
await client.connect();

const inputData = SequentialWorkflowInput.parse({
  agent_names: ["researcher", "writer", "editor"],
  initial_input: "Topic: durable execution",
  session_id: null,
  user_id: null,
  approval_between_steps: false,           // if true, an approval gate runs before each step after the first
  approval_timeout: 86400,
});
const handle = await client.startWorkflow("SequentialAgentWorkflow", inputData, { id: "seq-001" });
```

Signals: `submit_approval`, `cancel_workflow`. Queries: `get_status`,
`get_pending_approvals`.

> **TS difference.** Python passes the workflow method (`SequentialAgentWorkflow.run`);
> `TemporalClient.startWorkflow` takes the workflow type name. The input classes live at the package
> root, not in a `workflows.sequential_workflow` module.

---

## 3 · `ParallelAgentWorkflow`

Run a list of agents concurrently against the same input.

```ts
import { getTemporalClient, ParallelWorkflowInput } from "shyftlabs-continuum-ts/temporal";

const client = getTemporalClient();
await client.connect();

const inputData = ParallelWorkflowInput.parse({
  agent_names: ["seo_critic", "legal_critic", "tone_critic"],
  initial_input: "<draft>",
  merge_strategy: "structured",            // "concatenate" | "first_success" | "structured"
  timeout_per_agent: 300,
});
const handle = await client.startWorkflow("ParallelAgentWorkflow", inputData);
```

Signal: `cancel_workflow`. Query: `get_status`.

---

## 4 · `LoopAgentWorkflow`

Run one agent in a loop until it emits a termination phrase.

```ts
import { getTemporalClient, LoopWorkflowInput } from "shyftlabs-continuum-ts/temporal";

const client = getTemporalClient();
await client.connect();

const inputData = LoopWorkflowInput.parse({
  agent_name: "reviser",
  initial_input: "<draft>",
  max_iterations: 10,
  termination_phrase: "COMPLETE",          // case-insensitive substring match
  approval_per_iteration: false,
  approval_timeout: 86400,
});
const handle = await client.startWorkflow("LoopAgentWorkflow", inputData);
```

Signals: `submit_approval`, `cancel_workflow`. Query: `get_status` (with
iteration count), `get_pending_approvals`.

---

## 5 · `AgentActivityParams` / `AgentActivityResult`

Each agent step runs as the `run_agent_activity` activity:

```ts nocheck
AgentActivityParams {
  agent_name: string,
  input: string,
  session_id: string | null = null,
  user_id: string | null = null,
  metadata: Record<string, unknown> = {},
  tags: string[] = [],
}

AgentActivityResult {
  content: string,
  status: string,                          // "completed" | "error"
  structured_output: Record<string, unknown> | null = null,
  usage: Record<string, number> = {},      // prompt/completion/total tokens
  agents_used: string[] = [],
  error: string | null = null,
}
```

`AgentActivityResult.fromAgentResponse(resp)` converts an
`AgentResponse`-shaped object (snake_case fields) into the activity-shaped result for serialization.

> **TS difference.** The activities are exported under their Temporal type names,
> `run_agent_activity` and `send_notification_activity`, so Python workflows can call TS activities
> by name. `runAgentActivity` and `sendNotificationActivity` are camelCase aliases of the same
> functions.

---

## 6 · Notifications

`send_notification_activity` calls a registered handler:

```ts nocheck
NotificationParams {
  type: string,                            // e.g. "approval_required"
  payload: Record<string, unknown> = {},
}
```

Register the handler on the registry:

```ts
import { getAgentRegistry, type NotificationParams } from "shyftlabs-continuum-ts/temporal";

getAgentRegistry().setNotificationHandler(async (params: NotificationParams) => {
  console.log("notify", params.type, params.payload.request_id);
});
```

If no handler is registered, the activity logs a warning and returns
cleanly — the workflow does not fail.

---

## 7 · Tips

- **Validate steps locally** before submitting: `parseStep(myObject)`
  throws on bad input.
- **Use `AgentWorkflow` for anything non-trivial.** The convenience
  workflows are easier to reason about for fixed shapes; the general
  workflow handles approval gates, branches, and waits in one place.
- **Sequential ↔ Parallel ↔ Loop** can be **nested** by using
  `AgentWorkflow` and putting a `ParallelStep` inside a step list, etc.
- **Token usage** is rolled up per step into `step_results[i].usage` —
  add them yourself for a workflow-level total.
- **Mixed-language deployments**: Python and TS clients can start and signal workflows on either
  worker, but do not run Python and TS **workers on the same task queue**: their workflow code
  differs, so a replay on the other worker fails. Give each language its own queue.

---

## Gotchas

- **`startWorkflow` takes a type name string.** A typo is only caught by the worker, which fails the
  workflow task with "no such function is exported by the workflow bundle".
- **A `cancel_workflow` signal during an approval wait ends the run as `"rejected"`**, not
  `"cancelled"` (Python 2.1.0 behaves the same; kept for parity). Between steps it ends as
  `"cancelled"`.
- **A rejection inside a `ConditionalStep` branch only leaves the branch**: the run goes on and
  can end `"completed"` (Python parity).
- **Wait steps are durable timers.** `duration_seconds` outside 1–604800 fails validation before the
  run starts.
