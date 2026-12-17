# Temporal — Custom Workflows & Activities

The built-in workflows cover most patterns, but you can write your own
workflow functions and activities and have the worker pick them up
alongside the built-ins.

> **TS difference.** Python registers a `@workflow.defn` class and an `@activity.defn` function
> object. A TS workflow is an exported async function in a **module the worker bundles**, so you
> register the module's path with `worker.registerWorkflowsModule(path)`; the worker manager writes
> one bundle entry that re-exports the built-ins and your modules. Activities are registered by
> Temporal type name with `worker.registerActivity(name, fn)`.

---

## 1 · Custom workflow

Workflow code runs inside Temporal's deterministic V8 sandbox. **No I/O
allowed** — every side effect must go through an activity. Keep workflow modules free of Node
built-ins and of SDK runtime code: import `@temporalio/workflow` and, for types only,
`shyftlabs-continuum-ts/temporal/types`.

```ts
// translation-workflows.ts (a workflows module: bundled, deterministic)
import { proxyActivities, type RetryPolicy } from "@temporalio/workflow";
import type {
  AgentActivityParams,
  AgentActivityResult,
  WorkflowResult,
} from "shyftlabs-continuum-ts/temporal/types";

type AgentActivities = {
  run_agent_activity(params: AgentActivityParams): Promise<AgentActivityResult>;
};

const retry: RetryPolicy = { maximumAttempts: 3, initialInterval: "1s", backoffCoefficient: 2.0 };
const translate = proxyActivities<AgentActivities>({ startToCloseTimeout: "300s", retry });
const pick = proxyActivities<AgentActivities>({ startToCloseTimeout: "120s", retry });

/** The wire shape of AgentActivityParams: every field present, as Python sends it. */
const params = (agent_name: string, input: string): AgentActivityParams => ({
  agent_name,
  input,
  session_id: null,
  user_id: null,
  metadata: {},
  tags: [],
});

/**
 * Run the same input through multiple translators in parallel,
 * then have a reviewer agent choose the best.
 */
export async function TranslationFanoutWorkflow(inputText: string): Promise<WorkflowResult> {
  const translators = ["translator_french", "translator_german", "translator_spanish"];

  // Fan out
  const results = await Promise.all(
    translators.map((name) => translate.run_agent_activity(params(name, inputText))),
  );

  // Pick the best
  const chooser = await pick.run_agent_activity(
    params(
      "best_translation_picker",
      results.map((t) => `${t.agents_used[0]}:\n${t.content}`).join("\n\n"),
    ),
  );

  return {
    status: "completed",
    content: chooser.content,
    step_results: [...results, chooser],
    approval_decisions: [],
    error: null,
  };
}
```

### Register with the worker

```ts
import { fileURLToPath } from "node:url";
import { getAgentRegistry, getTemporalClient, getWorkerManager } from "shyftlabs-continuum-ts/temporal";

const client = getTemporalClient();
await client.connect();
const worker = getWorkerManager(client, getAgentRegistry());
worker.registerWorkflowsModule(fileURLToPath(new URL("./translation-workflows.js", import.meta.url)));
await worker.start();
```

`registerWorkflowsModule()` adds your module to the worker's workflow bundle
*before* it starts. The worker then accepts both built-in workflows
(`AgentWorkflow`, `SequentialAgentWorkflow`, …) and every function your module exports. Pass an
absolute path; `.ts` and `.js` modules both bundle.

### Submit it

```ts
import { getTemporalClient } from "shyftlabs-continuum-ts/temporal";

const client = getTemporalClient();
await client.connect();
const handle = await client.startWorkflow("TranslationFanoutWorkflow", "Hello world", {
  id: "translation-001",
  taskQueue: "orchestrator-agents",
});
const result = await handle.result();
```

---

## 2 · Custom activity

Activities are where I/O lives. Anything async works:
filesystem, HTTP, DB, queues, your own internal services. They run as ordinary Node code in the
worker process.

```ts
// activities.ts
export async function fetch_url_activity(url: string): Promise<string> {
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`GET ${url} failed with HTTP ${r.status}`);
  return r.text();
}
```

### Register with the worker

```ts
import { getWorkerManager } from "shyftlabs-continuum-ts/temporal";

declare function fetch_url_activity(url: string): Promise<string>; // from ./activities.ts

getWorkerManager().registerActivity("fetch_url_activity", fetch_url_activity);
```

### Use from a workflow

```ts
// in a workflows module
import { proxyActivities } from "@temporalio/workflow";
import type { AgentActivityParams, AgentActivityResult, WorkflowResult } from "shyftlabs-continuum-ts/temporal/types";

const { fetch_url_activity } = proxyActivities<{ fetch_url_activity(url: string): Promise<string> }>({
  startToCloseTimeout: "60s",
  retry: { maximumAttempts: 3 },
});
const { run_agent_activity } = proxyActivities<{
  run_agent_activity(params: AgentActivityParams): Promise<AgentActivityResult>;
}>({ startToCloseTimeout: "120s" });

export async function FetchAndSummarizeWorkflow(url: string): Promise<WorkflowResult> {
  const text = await fetch_url_activity(url);
  const summary = await run_agent_activity({
    agent_name: "summarizer",
    input: text,
    session_id: null,
    user_id: null,
    metadata: {},
    tags: [],
  });
  return { status: "completed", content: summary.content, step_results: [], approval_decisions: [], error: null };
}
```

---

## 3 · Determinism rules (read this!)

Workflow code is replayed during recovery. Anything that returns a
different result on replay breaks Temporal's contract. The TS sandbox enforces part of this for
you: `Date` and `Math.random()` are replaced by deterministic versions (workflow time and a seeded
generator), and Node built-ins are not available at all.

**Don't:**
- `crypto.randomUUID()` or a uuid library — use `uuid4()` from `@temporalio/workflow`
- Expect `Date.now()` / `new Date()` to be wall-clock time — in a workflow they return the
  workflow's (replayed) time; use it as such, never as a timer
- `setTimeout` / `setInterval` for waiting — use `sleep(...)` or `condition(...)`
- `fetch`, `node:fs`, database clients, `process.env` reads — call activities instead
- Import `shyftlabs-continuum-ts`, `shyftlabs-continuum-ts/core` logging or the agent registry in workflow code;
  log with `log` from `@temporalio/workflow`
- Module-level side effects (connections, timers) in a workflows module

**Do:**
- `await sleep(...)`, `await condition(...)`
- `defineSignal` / `defineQuery` with `setHandler`
- `proxyActivities(...)`, `executeChild(...)`, `startChild(...)`
- Keep the workflow body small — push complexity into activities

---

## 4 · Signals & queries

```ts
import { condition, defineQuery, defineSignal, setHandler } from "@temporalio/workflow";

export const cancelWorkflow = defineSignal("cancel_workflow");
export const injectInput = defineSignal<[string]>("inject_input");
export const getStatus = defineQuery<Record<string, unknown>>("get_status");

export async function MyWorkflow(): Promise<string> {
  let cancel = false;
  let injectedInput: string | null = null;

  setHandler(cancelWorkflow, () => {
    cancel = true;
  });
  setHandler(injectInput, (data) => {
    injectedInput = data;
  });
  setHandler(getStatus, () => ({ cancelled: cancel, injected: injectedInput !== null }));

  await condition(() => injectedInput !== null || cancel);
  if (cancel) return "cancelled";
  return `got: ${injectedInput}`;
}
```

Signal from outside:

```ts
import { getTemporalClient } from "shyftlabs-continuum-ts/temporal";

await getTemporalClient().signalWorkflow("workflow-id", "inject_input", "hello");
```

Query from outside:

```ts
import { getTemporalClient } from "shyftlabs-continuum-ts/temporal";

const status = await getTemporalClient().queryWorkflow("workflow-id", "get_status");
```

Signal and query **names** are plain strings on the wire, so a Python client can signal a TS
workflow (and the reverse) when both use the same names.

---

## 5 · Patterns

### Long-running with periodic heartbeat

```ts
import { Context } from "@temporalio/activity";

declare function done(): boolean;
declare function progress(): number;
declare const result: string;

export async function long_running_activity(_params: Record<string, unknown>): Promise<string> {
  while (!done()) {
    Context.current().heartbeat({ progress: progress() });
    await Context.current().sleep(5_000);
  }
  return result;
}
```

Set `heartbeatTimeout: "30s"` in the `proxyActivities` options of the calling workflow.

### Fan-out with bounded concurrency

```ts
import { proxyActivities } from "@temporalio/workflow";
import type { AgentActivityParams, AgentActivityResult } from "shyftlabs-continuum-ts/temporal/types";

const { run_agent_activity } = proxyActivities<{
  run_agent_activity(params: AgentActivityParams): Promise<AgentActivityResult>;
}>({ startToCloseTimeout: "60s" });

export async function BoundedFanoutWorkflow(items: string[]): Promise<AgentActivityResult[]> {
  const results: AgentActivityResult[] = new Array(items.length);
  let next = 0;
  // Five lanes, each taking the next item: at most five activities in flight.
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      const input = items[i] as string;
      results[i] = await run_agent_activity({
        agent_name: "worker",
        input,
        session_id: null,
        user_id: null,
        metadata: {},
        tags: [],
      });
    }
  };
  await Promise.all(Array.from({ length: 5 }, lane));
  return results;
}
```

### Child workflow

```ts
import { executeChild } from "@temporalio/workflow";

declare function OtherWorkflow(input: string): Promise<string>;
declare const childInput: string;

const result = await executeChild(OtherWorkflow, { args: [childInput], workflowId: "child-123" });
```

---

## 6 · Common errors

| Error | Cause |
|---|---|
| `Activity function <name> is not registered on this Worker` | You forgot `worker.registerActivity(name, fn)`, or the name differs |
| `Failed to initialize workflow of type '<name>': no such function is exported by the workflow bundle` | You forgot `worker.registerWorkflowsModule(path)`, or the function is not exported |
| `DeterminismViolationError` / non-determinism during replay | I/O, a new `uuid`, or changed control flow in the workflow body |
| Webpack errors while the worker starts | The workflows module imports a Node built-in or Node-only package |
| `task_queue` mismatch | Caller and worker use different `TEMPORAL_TASK_QUEUE` |
| `WorkflowExecutionAlreadyStartedError` | Re-using the same workflow `id` |

---

## Gotchas

- **Workflows are bundled, not imported.** Code that works when imported in a test can still fail to
  bundle; start a worker once (or use `@temporalio/testing`) to see bundle errors.
- **Activity payloads are JSON.** `AgentActivityParams` must carry every field (`session_id: null`,
  `metadata: {}`, ...) for a Python worker to accept it; build them in full or with
  `AgentActivityParams.parse(...)` outside workflow code.
- **Register before `start()`.** Modules and activities registered after the worker started are
  ignored until it restarts.
- **No Python `sandboxed=False`.** Every TS workflow runs in the sandbox; there is no opt-out.
