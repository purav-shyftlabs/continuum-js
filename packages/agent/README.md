# @shyftlabs/continuum-agent

The agent core of [Continuum for TypeScript](https://github.com/shyftlabs/continuum-ts) (port of
`continuum.agent`): `BaseAgent` and `AgentRunner` (`run`, `runStream`, `fork`, `saveTurn`), agent and
runner config, lifecycle hooks, structured outputs, ReAct and reasoning modes, handoffs, tool approval,
run-state persistence, the smart layer (tier routing), and the workflow agents (Sequential, Parallel,
Loop, Reflection, Router, Planner, DAG, Debate, Scatter, SupervisedSequential) with their `create*Agent`
factories. Run state, decision traces and streamed events are byte-compatible with Python continuum 2.1.0.

```bash
npm install @shyftlabs/continuum-agent @shyftlabs/continuum-runtime @shyftlabs/continuum-llm-openai openai
```

```ts
import "@shyftlabs/continuum-runtime"; // the global container (LLM, memory, session clients)
import "@shyftlabs/continuum-llm-openai/register";
import { AgentRunner, BaseAgent, EventType } from "@shyftlabs/continuum-agent";

const agent = new BaseAgent({ name: "hello-agent", instructions: "Be brief.", model: "gpt-4o-mini" });
const runner = new AgentRunner();

for await (const event of runner.runStream(agent, "Hi!")) {
  if (event.type === EventType.CONTENT_DELTA) process.stdout.write(String(event.data.content ?? ""));
}
```

Subpaths: `@shyftlabs/continuum-agent/workflow`, `/handoff`, `/persistence`, `/smart-layer`,
`/system-one-approval`. Optional peer: `ioredis` (run-state persistence).

Differences from Python:

- Constructors take one options object with camelCase fields; wire keys stay snake_case.
- Timestamps are `PyDateTime` values, so a Python-written timestamp re-emits byte for byte.
- Exceptions whose first Python parameter is a free `message` take `(message, options)`; the others
  take a single options object (`new HandoffLoopError({ fromAgent, toAgent, count })`).
- `AgentError`, `ModelAccessDeniedError`, the tool errors and `MemoryAccessDeniedError` are defined in
  `@shyftlabs/continuum-core`, `@shyftlabs/continuum-tools` and `@shyftlabs/continuum-memory` and re-exported here, so there is one
  class each. Python's `PolicyDeniedError` mixin is a brand: use `isPolicyDenied(e)` (or
  `e instanceof PolicyDeniedError`).
- `error_type` of a non-SDK error is its JS name (`TypeError`), not a Python class name.
- `CircuitBreaker` takes `{ threshold, cooldown, now }`; `now` is an injectable monotonic clock.

Docs: [agent.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/agent.md) ·
[GUIDE.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/GUIDE.md). Licensed under the
Apache License, Version 2.0.
