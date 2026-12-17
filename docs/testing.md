# Testing Continuum apps

How to test code built on Continuum without live LLM calls, Redis, or a Temporal server. This is the
user-facing testing story; the SDK's own test helpers (in the private `shyftlabs-continuum-ts/test-utils`
package) follow the same patterns. The examples use [vitest](https://vitest.dev); `node:test`,
`bun:test` and Jest work the same way. This page has no Python counterpart; it replaces the
`continuum-testing` guide of the Python repo.

Continuum's test-friendly seams:

1. `new Container(new ContainerConfig({ autoInitialize: false }))` — opt out of auto-init and inject
   stand-ins.
2. `container.setLlmClient(...)`, `setMemoryClient(...)`, `setSessionClient(...)` accept the real
   client, a subclass, or any object satisfying the `ILLMClient` / `IMemoryClient` /
   `ISessionClient` interfaces. `new AgentRunner({ container })` (or `{ llmClient }` directly)
   uses them.
3. `MemorySessionProvider` (in-process) or `ioredis-mock` stand in for Redis.
4. Every provider takes a `fetch` option, so recorded HTTP traffic can be replayed.
5. `resetContainer()`, `resetGlobalSession()`, `resetGlobalMemory()` and `resetAgentRegistry()`
   clear the process-wide singletons between tests.

---

## 1 · A mock LLM through the container

```ts
import { AgentRunner, BaseAgent, Container, ContainerConfig } from "shyftlabs-continuum-ts";
import { expect, it } from "vitest";

/** Satisfies ILLMClient: returns scripted replies in order. */
class MockLLM {
  constructor(private readonly replies: string[]) {}

  async chat(_messages: unknown[], _options?: Record<string, unknown>) {
    const content = this.replies.shift() ?? "mock reply";
    return {
      id: null,
      model: "mock",
      role: "assistant",
      content,
      tool_calls: null,
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      finish_reason: "stop",
    };
  }

  async *chatStream(_messages: unknown[], _options?: Record<string, unknown>) {
    const content = this.replies.shift() ?? "mock reply";
    for (const ch of content) yield { model: "mock", content: ch };
    yield { model: "mock", is_finished: true, finish_reason: "stop" };
  }

  countTokens(messages: unknown[]): number {
    return messages.length * 10;
  }
}

function mockRunner(replies: string[]): AgentRunner {
  const container = new Container(new ContainerConfig({ autoInitialize: false }));
  container.setLlmClient(new MockLLM(replies));
  container.setMemoryClient(null);
  container.setSessionClient(null);
  return new AgentRunner({ container });
}

it("returns the model's reply", async () => {
  const agent = new BaseAgent({ name: "t", instructions: "Answer briefly." });
  const resp = await mockRunner(["Hello, world!"]).run(agent, "anything");
  expect(resp.content).toBe("Hello, world!");
});
```

LLM responses use the snake_case wire shape of `LLMResponse` (`tool_calls`, `finish_reason`,
`usage.prompt_tokens`), the same JSON a provider returns.

> **TS difference.** Python tests mock with `MagicMock` / `AsyncMock`, which invent any attribute
> you touch. Build typed stand-ins instead (a small class like `MockLLM`, or
> `vi.fn().mockResolvedValue(...)` on a real object): the compiler then checks the stand-in against
> the interface the SDK calls.

---

## 2 · Clean globals between tests

```ts
import { resetContainer } from "shyftlabs-continuum-ts";
import { resetAgentRegistry } from "shyftlabs-continuum-ts/temporal";
import { resetGlobalMemory } from "shyftlabs-continuum-ts/memory";
import { resetGlobalSession } from "shyftlabs-continuum-ts/session";
import { afterEach, beforeEach } from "vitest";

beforeEach(() => {
  resetContainer();
  resetGlobalSession();
  resetGlobalMemory();
  resetAgentRegistry();
});
afterEach(() => resetContainer());
```

Settings are read from the environment when first used; set test values with `vi.stubEnv(...)`
(and `unstubEnvs: true` in the vitest config) before the code under test reads them.

---

## 3 · Sessions without a Redis server

For logic that only needs *a* session store, use the in-process provider:

```ts
import { ChatMessage } from "shyftlabs-continuum-ts/llm";
import { MemorySessionProvider, SessionClient, SessionConfig } from "shyftlabs-continuum-ts/session";
import { expect, it } from "vitest";

it("round-trips a message", async () => {
  const cfg = new SessionConfig({ enabled: true, provider: "memory", hash_session_ids: false });
  const sessions = new SessionClient({ sessionConfig: cfg, provider: new MemorySessionProvider(cfg) });

  const sid = await sessions.getOrCreateSession(null, "user-1", "conv-1");
  await sessions.addMessage(sid, ChatMessage.parse({ role: "user", content: "hi" }), { storeInMemory: false });
  const history = await sessions.getConversationHistory(sid);
  expect(history.map((m) => m.content)).toEqual(["hi"]);
});
```

To test the **Redis** provider itself (key layout, TTLs, the sliding window), give it an
`ioredis-mock` client, the TS counterpart of `fakeredis`:

```ts
import { SessionClient, SessionConfig } from "shyftlabs-continuum-ts/session";
import { fromIoredis, RedisSessionProvider } from "shyftlabs-continuum-ts/session-redis";
import type { Redis } from "ioredis";
// @ts-ignore: ioredis-mock ships no type declarations
import RedisMock from "ioredis-mock";

const redis = new RedisMock() as unknown as Redis;
const cfg = new SessionConfig({ enabled: true, provider: "redis" });
const provider = new RedisSessionProvider(cfg, { client: fromIoredis(redis) });
const sessions = new SessionClient({ sessionConfig: cfg, provider });
```

The keys and JSON it writes are the ones a Python service reads ([`interop.md`](interop.md)), so a
test can assert on `await redis.lrange(...)` directly.

---

## 4 · Replaying recorded HTTP ("cassettes")

Provider classes take a `fetch` implementation. Register a provider factory whose provider replays
recorded responses, and the whole stack (LLM client, runner, workflows) runs offline:

```ts
import { readFileSync } from "node:fs";
import { registerDefaultProvider } from "shyftlabs-continuum-ts/llm";
import { OpenAIProvider } from "shyftlabs-continuum-ts/llm-openai";

// One recorded response body per call, in order (your own recording format).
const recorded: unknown[] = JSON.parse(readFileSync("test/cassettes/greeting.json", "utf8"));

const replayFetch = async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
  const body = recorded.shift();
  if (body === undefined) throw new Error("cassette exhausted: an unexpected LLM call was made");
  return Response.json(body);
};

registerDefaultProvider(() => new OpenAIProvider({ apiKey: "test-key", fetch: replayFetch }));
```

`registerProvider("anthropic/", ...)` with `AnthropicProvider` from `shyftlabs-continuum-ts/llm-anthropic`
works the same way for prefixed models. To record, wrap the real `fetch` the same way and save each
response body. Scrub `Authorization`, `x-api-key` and any key-shaped value before committing a
recording.

The SDK's own cassettes (`conformance/cassettes/`, format `continuum-cassette/1`) are recorded by
the Python SDK and replayed by both test suites; they show the format if you want one that both
languages can read.

---

## 5 · Testing a System One backend: the contract kit

A custom System One classifier should pass the same contract suite as the built-in backends. It
ships publicly as `shyftlabs-continuum-ts/system-one/testing` (Python: `continuum.system_one.testing.SystemOneContract`):

```ts
import type { SystemOneClassifier } from "shyftlabs-continuum-ts/system-one";
import { defineSystemOneContract } from "shyftlabs-continuum-ts/system-one/testing";
import { describe } from "vitest";

declare function makeMyBackend(options?: { failing?: boolean }): SystemOneClassifier;

describe("MyBackend", () => {
  defineSystemOneContract({
    makeClassifier: () => makeMyBackend(),
    makeFailingClassifier: () => makeMyBackend({ failing: true }), // optional
    latencyBudgetMs: 2_000, // remote backends need slack for network time
  });
});
```

It registers seven tests with the Python test names (`test_declares_capabilities`,
`test_answer_keys_match_question_ids`, ...). The checks are also exported one by one
(`checkDeclaresCapabilities`, `checkAnswerKeysMatchQuestionIds`, ...) for other runners: pass
`{ it }` from `node:test` or `bun:test` as the second argument of `defineSystemOneContract`.

> **TS difference.** Python backends subclass `SystemOneContract`; TS registers the suite with a
> function call. The suite checks the adapter directly, not through `classify()`, so the shared
> validation layer cannot hide an adapter bug.

---

## 6 · Temporal workflows without a server

`@temporalio/testing` runs a local time-skipping server, so approval timeouts and wait steps finish
instantly. Run the built-in workflows with stub activities:

```ts
import { createRequire } from "node:module";
import { WorkflowInput, WorkflowResult, type AgentActivityParams } from "shyftlabs-continuum-ts/temporal";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { expect, it } from "vitest";

it("runs two agent steps", async () => {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  try {
    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: "test",
      workflowsPath: createRequire(import.meta.url).resolve("shyftlabs-continuum-ts/temporal/workflows"),
      activities: {
        run_agent_activity: async (p: AgentActivityParams) => ({
          content: `${p.agent_name}(${p.input})`,
          status: "completed",
          structured_output: null,
          usage: {},
          agents_used: [p.agent_name],
          error: null,
        }),
        send_notification_activity: async () => {},
      },
    });
    const input = WorkflowInput.parse({
      steps: [{ type: "agent", agent_name: "a" }, { type: "agent", agent_name: "b" }],
      initial_input: "x",
    });
    const raw = await worker.runUntil(
      env.client.workflow.execute("AgentWorkflow", { args: [input], workflowId: "t-1", taskQueue: "test" }),
    );
    expect(WorkflowResult.parse(raw).content).toBe("b(a(x))");
  } finally {
    await env.teardown();
  }
});
```

`createTimeSkipping()` downloads Temporal's test-server binary on first use. To test the agents
behind the activities, call `run_agent_activity` through `MockActivityEnvironment` from
`@temporalio/testing` with a registry whose runner factory returns a mock runner (§1).

---

## Gotchas

- **Inject before first use.** `AgentRunner` reads missing clients from the global container when it
  is constructed; set the stand-ins on the container first, then build the runner.
- **Set `autoInitialize: false`** on a test container, or the first access may try to build real
  clients from your environment.
- **`ioredis-mock` instances on one host share data.** Give each test its own store (for example a
  unique `host` option) when tests run concurrently.
- **Streams are async generators.** A mock `chatStream` must be an `async *` function; returning an
  array does not satisfy `AsyncIterable`.
- **Never reach real services by accident.** An empty cassette or a mock that throws on unexpected
  calls fails loudly; a fallback to the real provider would burn tokens in CI.
