# Temporal — Getting Started

[Temporal](https://temporal.io) gives Continuum **durable execution**:
agent workflows survive process crashes, can pause for human approval,
support automatic retries, and run for days or weeks without losing
state.

This guide walks through installing the optional dependencies, starting
the Temporal infrastructure, and running your first agent workflow.

> **TS difference.** The TypeScript SDK splits Temporal code in two. **Workflow code** is bundled
> separately (the worker's `workflowsPath`) and runs in a deterministic V8 sandbox, so it may import
> only `@temporalio/workflow` and pure helpers. **Activities, the client and the worker** run as normal
> Node code. `shyftlabs-continuum-ts/temporal` follows that split: `shyftlabs-continuum-ts/temporal/types` (payload models,
> config, errors, registry) works on any runtime, `shyftlabs-continuum-ts/temporal/workflows` is the workflow
> bundle, and the root entry adds the client, worker, activities and human-in-the-loop manager
> (Node only).

---

## 1 · Install the optional peers

```bash
pnpm add shyftlabs-continuum-ts @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity
```

The `@temporalio/*` packages are optional peer dependencies (Python: the `temporal` extra, which adds
`temporalio >= 1.23.0`). The SDK is built and tested against `1.27.0`; any `>=1.27.0 <2` works.
The umbrella exports the pure names (`WorkflowInput`, `getAgentRegistry`, ...) from
`shyftlabs-continuum-ts` and every Temporal name, runtime included, from `shyftlabs-continuum-ts/temporal`.
If you install the subpackages instead, use `shyftlabs-continuum-ts/temporal` plus `shyftlabs-continuum-ts/connectors`, which
`TemporalClient.connect()` loads at call time.

> **TS difference.** The worker runs on Temporal's native Rust core, so it needs **Node ≥ 22.12**.
> There is no Bun or Deno worker; see [`../runtime-support.md`](../runtime-support.md).

---

## 2 · Start the Temporal services

The Temporal server, UI and Postgres are part of the `full` profile of the bundled compose file:

```bash
npx continuum up full
```

| Service | Port |
|---|---|
| Temporal server (gRPC) | `localhost:7233` (`TEMPORAL_PORT`) |
| Temporal Web UI | http://localhost:8233 (`TEMPORAL_UI_PORT`) |
| Temporal Postgres | `127.0.0.1:5434` (`TEMPORAL_POSTGRES_PORT`) |

The Python page names a `temporal` compose profile and UI port 8080; the compose file shipped with
2.1.0 (and copied byte for byte here) uses the `full` profile and port 8233. See [`docker.md`](docker.md).

---

## 3 · Configure

Add to `.env` (same names and defaults as Python):

```env
TEMPORAL_ENABLED=true
TEMPORAL_HOST=localhost:7233
TEMPORAL_NAMESPACE=default
TEMPORAL_TASK_QUEUE=orchestrator-agents
TEMPORAL_ENABLE_HUMAN_IN_LOOP=true
TEMPORAL_APPROVAL_TIMEOUT_SECONDS=86400
TEMPORAL_WORKFLOW_EXECUTION_TIMEOUT=604800
TEMPORAL_ACTIVITY_START_TO_CLOSE_TIMEOUT=300
TEMPORAL_ACTIVITY_RETRY_MAX_ATTEMPTS=3
```

`TemporalConfig.fromSettings()` reads them on every call. Its fields keep the Python snake_case names
(`task_queue`, `approval_timeout_seconds`, ...).

---

## 4 · The 30-second mental model

Three actors, three lifecycles:

1. **Worker process** (long-running): polls the Temporal task queue,
   executes activities (each activity calls `AgentRunner.run()` for one
   registered agent).
2. **Workflow** (the durable plan): a declarative list of `AgentStep`,
   `ApprovalStep`, `ParallelStep`, `ConditionalStep`, `WaitStep`. Lives
   inside Temporal's database; resilient to crashes.
3. **Caller** (your app): submits a workflow with `WorkflowInput`, gets
   a handle, can `result()`, `signal()`, or `query()` it.

```text
caller ──▶ Temporal server ──▶ worker ──▶ AgentRunner ──▶ LLM/MCP
                       ▲                                    │
                       └──────── activity result ◀──────────┘
```

---

## 5 · Hello, durable workflow

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";
import {
  getAgentRegistry,
  getTemporalClient,
  getWorkerManager,
  WorkflowInput,
  WorkflowResult,
} from "shyftlabs-continuum-ts/temporal";

// 5.1  Register at least one agent, and say how activities build their runner
const registry = getAgentRegistry();
registry.register(
  new BaseAgent({
    name: "summarizer",
    instructions: "Summarize the input in two sentences.",
    model: "gpt-4o-mini",
  }),
);
registry.setRunnerFactory(() => new AgentRunner());

// 5.2  Connect & start the worker
//
// `worker.start()` begins polling and RETURNS IMMEDIATELY. The polling worker keeps the
// Node process alive; call `worker.stop()` to shut it down.
const client = getTemporalClient();
await client.connect();
const worker = getWorkerManager(client, registry);
await worker.start();

// 5.3  Submit a workflow
const handle = await client.runAgentWorkflow(
  WorkflowInput.parse({
    steps: [
      { type: "agent", agent_name: "summarizer" },
      { type: "wait", duration_seconds: 5 },
      { type: "agent", agent_name: "summarizer" },
    ],
    initial_input: "Temporal is a durable execution platform.",
  }),
  { id: "hello-temporal-001" },
);

const result = WorkflowResult.parse(await handle.result());
console.log(result.status, "=>", result.content);
await worker.stop();
await client.disconnect();
```

Open http://localhost:8233 — your workflow shows up there with full
event history.

> **TS difference.** Python's `AgentRegistry.get_runner()` falls back to a default `AgentRunner()`.
> The TS registry cannot import `shyftlabs-continuum-ts/agent` (that would make the pure `types` entry depend on
> the whole agent stack), so the worker process must call `registry.setRunnerFactory(...)` once.
> Without it every agent activity returns `status: "error"` with *"No runner factory set"*.

---

## 6 · Anatomy of `WorkflowInput`

```ts
import { WorkflowInput } from "shyftlabs-continuum-ts";

WorkflowInput.parse({
  steps: [                                   // Record<string, unknown>[], parsed via parseStep()
    { type: "agent",       agent_name: "...", input: "...", timeout: 300, retries: 3 },
    { type: "approval",    description: "...", approvers: ["alice"], timeout: 86400 },
    { type: "parallel",    agents: [{ type: "agent", agent_name: "a" }, { type: "agent", agent_name: "b" }], merge_strategy: "concatenate" },
    { type: "conditional", condition_agent: "is_done", condition_input: "...", if_true: [], if_false: [] },
    { type: "wait",        duration_seconds: 60 },
  ],
  initial_input: "…",
  session_id: null,
  user_id: null,
  metadata: {},
});
```

Step types are validated up-front via `parseStep()`; invalid steps
fail fast before any LLM call.

> **TS difference.** The payload models are zod schemas with the same name as their type.
> `WorkflowInput.parse(data)` is pydantic's `WorkflowInput.model_validate(data)`: it fills every
> default (so the JSON on the wire has the same keys as Python's) and throws a `ZodError` where
> pydantic raises `ValidationError`. Wire fields stay snake_case.

---

## 7 · Production deployment outline

In production, run the worker as its own process:

```ts
// worker-main.ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";
import {
  getAgentRegistry,
  getTemporalClient,
  getWorkerManager,
} from "shyftlabs-continuum-ts/temporal";

declare function allAgents(): BaseAgent[]; // your app's agents

const registry = getAgentRegistry();
registry.registerMany(allAgents());
registry.setRunnerFactory(() => new AgentRunner());
const client = getTemporalClient();
await client.connect();
const worker = getWorkerManager(client, registry);
await worker.start();

// `start()` returns once the worker polls. Stop it cleanly on shutdown.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void worker.stop().then(() => client.disconnect()));
}
```

Your API process is the **caller**:

```ts
import { getTemporalClient, WorkflowInput } from "shyftlabs-continuum-ts/temporal";

export async function submit(requestId: string, steps: Record<string, unknown>[], text: string) {
  const client = getTemporalClient();
  if (!client.isConnected) await client.connect();
  const handle = await client.runAgentWorkflow(
    WorkflowInput.parse({ steps, initial_input: text }),
    { id: requestId },
  );
  return { workflow_id: handle.workflowId };
}
```

---

## 8 · Where to go next

- [`workflow-patterns.md`](workflow-patterns.md) — every step type with
  examples
- [`custom-agents.md`](custom-agents.md) — registering your own agents
- [`custom-workflows.md`](custom-workflows.md) — writing custom
  workflow functions and activities
- [`human-in-loop.md`](human-in-loop.md) — approval gates,
  notifications, escalation
- [`docker.md`](docker.md) — what each Temporal service does
- [`../interop.md`](../interop.md) — Python and TS clients and workers on one Temporal server

---

## Gotchas

- **The worker is Node only.** `@temporalio/worker` loads a native module, so host workers on Node.
  The pure `shyftlabs-continuum-ts/temporal/types` entry (payload models, registry) works on every runtime.
- **Set a runner factory in the worker process** (§5). Python builds a default runner; TS does not.
- **Activities read the global registry.** `run_agent_activity` calls `getAgentRegistry()`, as in
  Python, so register agents on the global registry, not on a `new AgentRegistry()`.
- **`start()` does not block.** It returns once polling begins; there is no `_worker_task` to await.
  Call `stop()` before exiting, or in-flight activities are abandoned until Temporal retries them.
- **`handle.result()` is `unknown`.** Parse it with `WorkflowResult.parse(...)` to get typed fields.
