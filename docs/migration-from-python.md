# Migrating from Continuum for Python

How Continuum for Python 2.1.0 code maps to the TypeScript port. The two SDKs have the same features
and share their wire formats (Redis sessions, decision traces, run state, streaming events, Temporal
payloads), so you can move one service at a time; [`interop.md`](interop.md) covers running both side
by side. This page has no Python counterpart.

---

## 1 · Packages and imports

| Python | TypeScript |
|---|---|
| `pip install shyftlabs-continuum` | `pnpm add shyftlabs-continuum-ts` (brings the providers and their SDKs, as the Python base install does) |
| `pip install "shyftlabs-continuum-ts[temporal]"` | `pnpm add @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity` |
| `from continuum import X` / `from continuum.agent import X` | `import { X } from "shyftlabs-continuum-ts"` (or the owning package, e.g. `shyftlabs-continuum-ts/agent`) |
| `from continuum.temporal import TemporalClient` | `import { TemporalClient } from "shyftlabs-continuum-ts/temporal"` |
| `continuum.__version__` | `VERSION` (every package exports it) |
| `continuum up` | `npx continuum up` (`shyftlabs-continuum-ts/cli`, same commands and compose file) |

The umbrella re-exports the public API of every package. Smaller installs import the subpackages
directly; [`runtime-support.md`](runtime-support.md) lists them with their optional peers.

---

## 2 · Names: snake_case → camelCase

Functions, methods, options and class fields become camelCase. Class names stay the same.

| Python | TypeScript |
|---|---|
| `BaseAgent(name="a", instructions="…", output_schema=M)` | `new BaseAgent({ name: "a", instructions: "…", outputSchema: M })` |
| `AgentConfig(max_turns=10, tool_approval={"*delete*"})` | `new AgentConfig({ maxTurns: 10, toolApproval: ["*delete*"] })` |
| `await runner.run(agent, "hi", session_id=s, user_id=u)` | `await runner.run(agent, "hi", { sessionId: s, userId: u })` |
| `async for ev in runner.run_stream(agent, "hi")` | `for await (const ev of runner.runStream(agent, "hi"))` |
| `resp.structured_output`, `resp.agents_used` | `resp.structuredOutput`, `resp.agentsUsed` |
| `create_sequential_agent(name="p", agents=[a, b])` | `createSequentialAgent("p", [a, b])` |
| `get_container()`, `container.set_llm_client(x)` | `getContainer()`, `container.setLlmClient(x)` |
| `settings.session_redis_host` | `settings.sessionRedisHost` |
| `registry.register_many(agents)` | `registry.registerMany(agents)` |

**What stays snake_case:** everything that is wire data. JSON keys in Redis, decision traces and
Temporal payloads; streaming event `data` keys (`ev.data.tool_name`); the fields of payload models
(`WorkflowInput.initial_input`, `ApprovalDecision.decided_by`); error `context` keys; and the
config classes that mirror a dict Python code also builds (`SessionConfig`, `TemporalConfig`,
`ObservabilityConfig` take snake_case fields). Environment variable names are unchanged.

Python keyword arguments become one options object as the last parameter. Positional parameters stay
positional.

---

## 3 · pydantic → zod

| Python | TypeScript |
|---|---|
| `class Result(BaseModel): ...` | `const Result = z.object({ ... })` (zod 3) |
| `output_schema=Result` | `outputSchema: defineOutputSchema("Result", Result)` |
| `Model.model_validate(data)` | `Model.parse(data)` |
| `pydantic.ValidationError` | `ZodError` |
| `model.model_dump()` | the parsed value is already a plain object |

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";
import { defineOutputSchema } from "shyftlabs-continuum-ts/llm";
import { z } from "zod";

const Sentiment = defineOutputSchema(
  "Sentiment",
  z.object({ sentiment: z.enum(["positive", "negative", "neutral"]), confidence: z.number() }),
);

const agent = new BaseAgent({ name: "s", instructions: "Classify the sentiment.", outputSchema: Sentiment });
const resp = await new AgentRunner().run(agent, "I love it!");
const result = resp.structuredOutput as z.infer<typeof Sentiment.schema> | null;
```

`defineOutputSchema` gives the schema the name the model sees (Python uses the class `__name__`).
The SDK's own payload models are zod schemas with a type of the same name, so
`WorkflowInput.parse({...})` both validates and fills defaults.

---

## 4 · Decorators → wrapper functions

Python decorators become higher-order functions that take the function and return the wrapped one.

| Python | TypeScript |
|---|---|
| `@observe(name="lookup")` on a function | `const lookup = observe({ name: "lookup" })(lookupImpl)` |
| `@function_tool` / `function_tool(fn)` | `functionTool(fn, { name, description, schema: z.object({...}) })` |
| `@workflow.defn` class | an exported async workflow function ([`temporal/custom-workflows.md`](temporal/custom-workflows.md)) |
| `@activity.defn` | a plain async function passed to `worker.registerActivity(name, fn)` |

```ts
import { observe } from "shyftlabs-continuum-ts";
import { functionTool, MCPServerFunction } from "shyftlabs-continuum-ts/tools";
import { z } from "zod";

async function lookupOrderImpl(orderId: string): Promise<string> {
  return `order ${orderId}: shipped`;
}
const lookupOrder = observe({ name: "lookup_order" })(lookupOrderImpl);

const orderTool = functionTool((args) => lookupOrder(String(args.order_id)), {
  name: "lookup_order",
  description: "Look up an order's status.",
  schema: z.object({ order_id: z.string() }),
});
const server = new MCPServerFunction("orders", [orderTool]);
```

A function tool receives one arguments object (`fn(args)`), not keyword arguments. Tool argument
names are wire data and stay snake_case.

---

## 5 · Async, context and sync mirrors

| Python | TypeScript |
|---|---|
| `asyncio.run(main())` | top-level `await` in an ES module |
| `asyncio.gather(...)` | `Promise.all(...)` |
| `asyncio.wait_for(x, t)` | an `AbortSignal` / `AbortSignal.timeout(ms)` passed to the call |
| `contextvars.ContextVar` | `createContextVar(name, default)` over `AsyncLocalStorage` |
| `memory.add_sync(...)`, `llm.chat_sync(...)` and the other `*_sync` methods | **dropped**: `await` the async method. JavaScript cannot block on a promise |
| `async with client:` | call `close()` / `shutdown()` in a `finally` |
| Lifecycle hooks (`on_start`, `on_end`, ...) are sync; an `async def` hook is not awaited | the same: hooks are typed `=> void` and a returned `Promise` is not awaited |

Timeouts in options stay in **seconds** where Python used seconds (`approvalTimeout: 600`,
`TemporalConfig.approval_timeout_seconds`), so values copy across unchanged.

---

## 6 · Errors

Error classes keep their Python names and hierarchy: `OrchestratorError`, `ConfigurationError`,
`ValidationError`, `ProviderError`, `MaxTurnsExceededError`, `AgentNotRegisteredError`, ... Each one's
`name` is the Python class name, and `errorCode`, `category`, `severity` and `context` carry the same
values, so logs and dashboards keyed on them keep working.

```ts
import { AgentRunner, BaseAgent, MaxTurnsExceededError, OrchestratorError } from "shyftlabs-continuum-ts";

try {
  await new AgentRunner().run(new BaseAgent({ name: "a", instructions: "…" }), "hi");
} catch (err) {
  if (err instanceof MaxTurnsExceededError) console.warn("too many turns", err.context);
  else if (err instanceof OrchestratorError) console.error(err.errorCode, err.message);
  else throw err;
}
```

| Python | TypeScript |
|---|---|
| `except SomeError as e:` | `catch (err) { if (err instanceof SomeError) ... }` |
| `e.error_code`, `e.original_error` | `err.errorCode`, `err.originalError` (also `err.cause`) |
| `e.to_dict()` | `err.toDict()` (redacted, same keys) |
| built-in `ValueError` | `Error`, or a `RangeError` subclass named `ValueError` where callers match on it |
| built-in `TypeError` | `TypeError` |
| `asyncio.CancelledError` | an `AbortError` from the signal, or Temporal's `CancelledFailure` in workflows |

Error **messages** are byte-identical to Python's where they are part of the contract (tool approval
denials, session ownership errors, validation messages shown to the model).

---

## 7 · Things that work differently

- **Temporal**: workflows are functions in a bundled module, registered by path; the worker is Node
  only; the agent registry needs a runner factory ([`temporal/getting-started.md`](temporal/getting-started.md)).
- **`.env` loading**: Node's `process.loadEnvFile` never overrides variables already set and does no
  `${VAR}` interpolation (python-dotenv does).
- **Local models**: no MLX backend; the local NLI backend runs transformers.js with ONNX weights, and
  Laya is not part of the port ([`runtime-support.md`](runtime-support.md) §4).
- **Headroom**: sidecar HTTP mode only.
- **Tests**: `pytest` fixtures become vitest helpers; `fakeredis` becomes `ioredis-mock`
  ([`testing.md`](testing.md)).
- **Langfuse traces per run**: each top-level `run()`, `runStream()`, workflow run and `fork()` owns
  its own trace; Python reuses the first run's trace for every later run in the same async context.
  `fork()` is traced like `run()` (with `parent_run_id` and `forked_from_step` metadata); Python's
  fork records no trace of its own ([`observability.md`](observability.md) §5).
- **Langfuse start-up**: the `langfuse` SDK is imported asynchronously; the runner waits for it
  before the first trace (`observabilityReady()`), so nothing is lost when a runner is built right
  after the imports ([`observability.md`](observability.md) §8).
- **Flushing**: `process.exit()`, signals and serverless freezes skip the exit flush; `await
  flushLangfuse()` or `shutdownOrchestrator()` first ([`observability.md`](observability.md) §10).

---

## Gotchas

- **Snake_case in camelCase code.** Payload models and wire data keep snake_case on purpose; do not
  "fix" `initial_input` or `ev.data.tool_name`, or Python readers stop understanding the data.
- **zod 3, not zod 4.** The SDK is built on zod 3; a zod 4 schema passed as a tool schema is refused
  with a clear error. Import from `zod` 3.x (or `zod/v3`).
- **No implicit sync calls.** Code that called a `*_sync` method from a sync function must become
  async; there is no shim.
- **Integer-like dict keys.** JavaScript objects order integer-like keys first. The SDK keeps Python's
  order where it is visible on the wire (it uses `Map`s there); your own objects follow JavaScript rules.
