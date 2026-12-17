# Temporal — Registering Custom Agents

Workflows look up agents **by name** from a registry at activity
execution time. Any `BaseAgent` works — including workflow agents like
`SequentialAgent` or `RouterAgent` — as long as it's registered before
the worker spins up an activity.

```ts
import { AgentRegistry, getAgentRegistry, resetAgentRegistry } from "shyftlabs-continuum-ts/temporal";
```

The registry lives **in the worker process**: activities run there and read the process-global
registry. Callers that only submit workflows do not need to register anything.

---

## 1 · Register agents

```ts
import { BaseAgent } from "shyftlabs-continuum-ts";
import { getAgentRegistry } from "shyftlabs-continuum-ts/temporal";

const registry = getAgentRegistry();               // process-wide singleton

registry.register(
  new BaseAgent({
    name: "summarizer",
    instructions: "Summarize the input.",
    model: "gpt-4o-mini",
  }),
);
registry.register(
  new BaseAgent({
    name: "translator",
    instructions: "Translate to French.",
  }),
);
```

Or batch:

```ts
import type { BaseAgent } from "shyftlabs-continuum-ts";
import { getAgentRegistry } from "shyftlabs-continuum-ts/temporal";

declare const summarizer: BaseAgent, translator: BaseAgent, reviewer: BaseAgent;
getAgentRegistry().registerMany([summarizer, translator, reviewer]);
```

The registry uses `agent.name` as the lookup key — names must be
unique across all registered agents.

> **TS difference.** Python guards the registry with a `threading.Lock`. No registry method awaits,
> so each one runs atomically on the event loop and needs no lock. Each `worker_threads` thread loads
> its own copy of the module, so it has its own registry.

---

## 2 · `AgentRegistry` API

| Method | Returns | Notes |
|---|---|---|
| `register(agent)` | `void` | Add (or overwrite) an agent |
| `registerMany(agents)` | `void` | Bulk register (any iterable) |
| `get(name)` | `BaseAgent` | Throws `AgentNotRegisteredError` if missing |
| `listAgents()` | `string[]` | Names, in insertion order |
| `setRunnerFactory(factory)` | `void` | Factory `() => AgentRunner` (used in activities); drops the cached runner |
| `getRunner()` | `AgentRunner` | Builds the runner once from the factory, then caches it |
| `setNotificationHandler(handler)` | `void` | `async (params: NotificationParams) => void` |
| `getNotificationHandler()` | `NotificationHandler \| null` | |
| `clear()` | `void` | Wipe the registry (testing) |

> **TS difference.** `getRunner()` without a factory throws *"No runner factory set"* instead of
> building a default `AgentRunner()`: the registry is part of the dependency-free
> `shyftlabs-continuum-ts/temporal/types` entry and cannot import `shyftlabs-continuum-ts/agent`. Every worker sets a
> factory (§3).

---

## 3 · Wiring shared services to workflow runs

Activities build their runner through the registry's `runnerFactory`. To share a memory client,
session client, or custom container, build the runner with it:

```ts
import { AgentRunner, Container, ContainerConfig } from "shyftlabs-continuum-ts";
import { getAgentRegistry } from "shyftlabs-continuum-ts/temporal";

const container = new Container(new ContainerConfig({ enableMemory: true, enableSession: true }));

getAgentRegistry().setRunnerFactory(() => new AgentRunner({ container }));
```

The plain `() => new AgentRunner()` uses the global `Container` singleton — that's usually fine for
most projects.

---

## 4 · Workflow agents inside Temporal

Workflow agents (`SequentialAgent`, `RouterAgent`, etc.) are themselves
`BaseAgent` subclasses, so they register the same way:

```ts
import { BaseAgent, createSequentialAgent } from "shyftlabs-continuum-ts";
import { getAgentRegistry, WorkflowInput } from "shyftlabs-continuum-ts/temporal";

const researcher = new BaseAgent({ name: "researcher", instructions: "…" });
const writer = new BaseAgent({ name: "writer", instructions: "…" });
const editor = new BaseAgent({ name: "editor", instructions: "…" });

const pipeline = createSequentialAgent("content-pipeline", [researcher, writer, editor]);

getAgentRegistry().registerMany([researcher, writer, editor, pipeline]);

// In WorkflowInput:
WorkflowInput.parse({ steps: [{ type: "agent", agent_name: "content-pipeline" }], initial_input: "…" });
```

The pipeline runs as one Temporal activity — durability is at the
**Temporal step** boundary, not at the inner sub-agent boundary.

---

## 5 · Inside `run_agent_activity`

For reference, this is what the activity does (so you understand what
becomes durable):

1. `Context.current().heartbeat("Running agent: <agent_name>")`, then a heartbeat every
   `HEARTBEAT_INTERVAL` (15) seconds while the agent runs
2. `runner = registry.getRunner()`
3. `agent = registry.get(params.agent_name)`
4. `response = await runner.run(agent, params.input, { sessionId: params.session_id,
   userId: params.user_id, metadata: params.metadata, tags: params.tags })`
5. Return `AgentActivityResult.fromAgentResponse(response)`

If any step throws, the activity catches it and returns a result with
`status: "error"` and `error: String(err)` (Python `str(exc)`). Temporal does not retry a returned
error result; the workflow then decides what to do based on its step config.

---

## 6 · Exception: `AgentNotRegisteredError`

```ts
import { AgentNotRegisteredError } from "shyftlabs-continuum-ts/temporal";
```

Thrown when a workflow references an unknown `agent_name`. Carries
`agent_name` and `available_agents` in its `context` object for fast
debugging (snake_case keys, the same as Python's context dict).

---

## 7 · Patterns

### Per-environment agents

```ts
import { BaseAgent } from "shyftlabs-continuum-ts";
import { getAgentRegistry } from "shyftlabs-continuum-ts/temporal";

const productionAgents = (): BaseAgent[] => [
  new BaseAgent({ name: "summarizer", model: "gpt-4o", instructions: "…" }),
  new BaseAgent({ name: "translator", model: "claude-sonnet-4-20250514", instructions: "…" }),
];

const devAgents = (): BaseAgent[] => [
  new BaseAgent({ name: "summarizer", model: "gpt-4o-mini", instructions: "…" }),
  new BaseAgent({ name: "translator", model: "gpt-4o-mini", instructions: "…" }),
];

getAgentRegistry().registerMany(process.env.NODE_ENV === "production" ? productionAgents() : devAgents());
```

### Hot-replacing an agent

```ts
import { BaseAgent } from "shyftlabs-continuum-ts";
import { getAgentRegistry } from "shyftlabs-continuum-ts/temporal";

getAgentRegistry().register(new BaseAgent({ name: "summarizer", instructions: "<v2 prompt>" }));
```

`register()` overwrites in place — activities scheduled from now on pick up the change
instantly. Activities that already completed keep their recorded results, because Temporal replays
history deterministically.

### Tests

```ts
import { resetAgentRegistry } from "shyftlabs-continuum-ts/temporal";
import { beforeEach } from "vitest";

beforeEach(() => {
  resetAgentRegistry();
});
```

---

## Gotchas

- **Register on the global registry.** `getWorkerManager(client, registry)` accepts a registry for
  Python parity, but the activities always read `getAgentRegistry()`.
- **No factory, no runs.** Forgetting `setRunnerFactory` turns every agent step into an `"error"`
  result rather than a crash, so check `step_results[i].error`.
- **Names are the contract.** Python and TS workers resolve the same `agent_name` strings; keep them
  identical if both languages serve workflows.
