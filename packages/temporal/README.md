# @shyftlabs/continuum-temporal

Durable Temporal workflows for Continuum agents: workflows, activities, client, worker and
human-in-the-loop approval gates.

```bash
npm install @shyftlabs/continuum-temporal @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity
```

```ts
import { AgentStep, WorkflowInput } from "@shyftlabs/continuum-temporal/types";

const input = WorkflowInput.parse({
  steps: [AgentStep.parse({ agent_name: "researcher" }), AgentStep.parse({ agent_name: "writer" })],
  initial_input: "AI in healthcare",
  session_id: null,
  user_id: "user-123",
  metadata: {},
});
console.log(JSON.stringify(input)); // the workflow payload JSON (snake_case wire keys)
```

- `@shyftlabs/continuum-temporal/types` — pure, works anywhere: the workflow payload models (`AgentStep`,
  `ApprovalStep`, `WorkflowInput`, `WorkflowResult`, ...; `X.parse(data)` validates and fills
  defaults), `parseStep`, `isAuthorized`, `TemporalConfig`, the Temporal errors and the
  `AgentRegistry`. It imports no `@temporalio/*` package.
- `@shyftlabs/continuum-temporal` — everything above plus the runtime (workflows, activities, client, worker,
  human-in-the-loop), which is Node only and needs the `@temporalio/*` peers.

The agent registry is per module instance: each `worker_threads` thread has its own registry.

Docs: [temporal/getting-started.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/temporal/getting-started.md). Licensed under the Apache License, Version 2.0.
