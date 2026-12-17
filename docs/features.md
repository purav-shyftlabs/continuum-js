# Continuum: Complete Feature Reference

Full inventory of every feature available in Continuum for TypeScript, compiled from source and kept
in step with Python Continuum 2.1.0 (Python's reference was updated at 2026-05-19). Organised by layer so
you can find what you need and know where to look in the code.

The **Runtime** column says where a feature runs:

- **All**: Node, Bun, Deno, and edge runtimes (Cloudflare Workers, Vercel Edge); needs only `fetch` and
  standard JavaScript (hashing comes from `@noble/hashes`).
- **N/B/D**: Node, Bun and Deno; needs a Node API (child processes, TCP sockets, signals, files).
- **Node**: Node only, because a dependency needs it (`better-sqlite3`, the Temporal core bridge,
  `deepeval`).

The per-package matrix, optional peers and known gaps are in [`runtime-support.md`](runtime-support.md).

---

## LLM & Model Layer

| Feature | Description | Runtime |
| --- | --- | --- |
| Multi-provider support | Provider-agnostic by design. Ships three native-SDK providers (OpenAI, Anthropic, Google Gemini, not proxied) plus an optional Smart Gateway that routes many more models through one endpoint. Every backend implements one small interface (`BaseProvider`) and returns a normalized response, so adding another is a self-contained adapter registered with `registerProvider()`, not a framework change. Providers live in `shyftlabs-continuum-ts/llm-openai` and `shyftlabs-continuum-ts/llm-anthropic` and register on import. | All |
| Priority dispatcher | Queues external API calls by request priority (1–10) under load | All |
| Two-level dispatcher | For self-hosted models (vLLM, SGLang): stage priority × request priority | All |
| Smart layer / tier classifier | Routes to cheap vs. expensive models by query complexity; supports fixed rules, JSON classifier, remote Qwen, or local Qwen (`shyftlabs-continuum-ts/agent/smart-layer`) | All |
| Streaming | `runner.runStream()` yields real-time events: content delta, tool calls, handoffs, routing decisions, memory retrieval/storage; event types and `data` keys are byte-identical to Python | All |
| Structured output | JSON mode, zod output schemas (`defineOutputSchema(name, schema)`, Python: Pydantic models), strict mode | All |
| Token counting | `js-tiktoken` with Python tiktoken's model table, through the lazy entry `shyftlabs-continuum-ts/llm/tokenizer`; a chars/4 estimate without it | All |

---

## Agent Core

| Feature | Description | Runtime |
| --- | --- | --- |
| BaseAgent | Model, instructions, tools, handoffs, memory, policy: all configurable per agent | All |
| Template variables | `{user_id}`, `{date}`, custom `{slots}` resolved in the system prompt at runtime (Python `str.format_map` semantics) | All |
| Few-shot examples | `examples` list auto-appended to the system prompt as an Examples block | All |
| Dynamic instruction modifiers | Functions applied to the prompt at runtime (e.g. add tier-specific text) | All |
| Input validation | zod `inputSchema` checked before the LLM is called | All |
| Input sanitization | Prompt injection detection at the system boundary | All |
| Input/output scanners | Pluggable functions for PII redaction, content filtering, custom safety checks | All |
| Lifecycle hooks | `onStart`, `onEnd`, `onError`, `onToolCall`, `onHandoff` | All |
| Reasoning mode | Silent think-first LLM pass before the main turn loop | All |
| ReAct mode | Injects a `think` tool so the LLM expresses Thought/Action/Observation steps | All |
| Reflection / self-critique | Inner agent + critic in a configurable self-critique loop (`ReflectionConfig`) | All |
| Agent cloning | `agent.clone(overrides)`: deep copy with field overrides | All |
| Agent as tool | Wrap any agent as a callable tool for another agent (`agentAsTool`) | All |
| Run state persistence | Full state (messages, handoff chain, turn count) stored in Redis per run, in Python's JSON format | N/B/D (`ioredis`) |
| Decision trace | Per-run trace of every decision (schema v2), fork and diff (`shyftlabs-continuum-ts/trace`); Redis store shared with Python | All (Redis store: N/B/D, or any client with `setex`/`get`/`del`) |
| Circuit breaker | Opens after N failures, cools down before retrying | All |
| Retry logic | Configurable retry count on transient failures | All |

---

## Workflow Agents

| Agent | Pattern | Runtime |
| --- | --- | --- |
| `RouterAgent` | LLM, rule-based, hybrid, or System One routing to one of N target agents | All |
| `SequentialAgent` | Pipeline: each agent's output is the next agent's input | All |
| `ParallelAgent` | Same input to all agents concurrently; merge strategies: concatenate, LLM summarize, structured dict, first-success | All |
| `LoopAgent` | Iterates until a termination condition: LLM decision, System One, tool call, regex match, or custom function | All |
| `ReflectionAgent` | Inner agent + critic loop; retries until the critic approves or `maxReflections` is reached | All |
| `PlannerAgent` | LLM generates a step-by-step plan, executes each step; re-plans on failure | All |
| `DAGAgent` | Dependency-aware workflow; independent stages run in parallel automatically | All |
| `DebateAgent` | Pro agent + con agent run concurrently; judge synthesizes a balanced answer | All |
| `ScatterAgent` | LLM splits the task into N slices, one slice per agent, all run in parallel (scatter/gather) | All |
| `SupervisedSequentialAgent` | Sequential pipeline with an LLM quality gate after each step; retries below the score threshold | All |

Each has a `create*Agent` factory (`createRouterAgent`, `createDagAgent`, …), exported from
`shyftlabs-continuum-ts/agent`.

---

## Multi-Agent Coordination

| Feature | Description | Runtime |
| --- | --- | --- |
| Handoffs | Agent delegates mid-conversation to another agent (tool prefix `handoff_to_<target>`) | All |
| History transfer modes | Full history, LLM summary, last-N messages, or hybrid (summary + recent N) | All |
| Handoff depth limit | Configurable max nested handoff depth | All |
| Return-to-parent | Target agent returns control to the caller after completing its task | All |
| Agent registry | Named agents registered in the runner for lookup and handoff routing | All |
| Handoff chain tracking | Full audit trail of which agents were involved in a run, stored in `RunState` | All |

---

## Tool Execution

| Feature | Description | Runtime |
| --- | --- | --- |
| MCP integration | stdio, SSE, and streamable HTTP transports over `@modelcontextprotocol/sdk` | stdio: N/B/D; SSE, HTTP: All |
| Function tools | In-process tools with a zod or JSON Schema: `functionTool(fn, { name, description, schema })` (Python: the `function_tool` decorator) | All |
| Tool registry | Maps tool names to MCP server + tool definition | All |
| Namespace support | `server__tool_name` prefixing to avoid cross-server name collisions | All |
| Parallel tool calls | Up to N concurrent tools per turn | All |
| Rate limiting | Token-bucket rate limiter per `ToolExecutor` | All |
| Concurrency control | Semaphore-based cap on concurrent calls | All |
| Per-tool timeout | Returns a structured error message to the LLM on expiry | All |
| Context variable injection | Auto-injects captured session vars (e.g. `session_id`, `auth_token`) into tool arguments | All |
| Context variable capture | Extracts and persists key values from tool responses across turns | All |
| Tool filters | Static allowlists (`ToolFilterStatic`), function filters, context-aware filters | All |
| Tool attention | Semantic per-turn routing: sends only the K most relevant tool schemas to the LLM, reducing token cost when an agent has many tools (`ToolAttentionConfig`) | All |
| Tool pinning and drift | Pin files byte-identical to Python's, catalogue digests, drift detection, `continuum mcp inspect/diff/approve` | Pin-file I/O: N/B/D; review helpers: All |
| Run artifacts | Full MCP response data (widgets, structured content) collected per run and returned in `AgentResponse.runArtifacts` | All |

---

## Security & Access Control

| Feature | Description | Runtime |
| --- | --- | --- |
| PolicyStore | Deny-overrides ACL engine; glob pattern matching on subject × resource (a hand-ported Python `fnmatch`). `defaultEffect` controls no-match behaviour (`"allow"` default; `"deny"` fails closed). Use `PolicyStore.defaultDeny([...])` for a secure default-deny store | All |
| AccessPolicy | Resource families: `llm:<model>`, `tool:<name>`, `memory:<scope>`, `telemetry`, `session` (glob or exact). **MCP** tools are namespaced by default, so their resource is `tool:<server>__<name>`: write `tool:*__delete_*`, or `tool:*delete_*` to cover local function tools too. Local function tools keep bare names. See [tools.md §6.5](tools.md) | All |
| strictSecurity | `new AgentConfig({ strictSecurity: true })` throws at construction if an agent has side-effectful tools but no `policyStore` (otherwise a warning is logged). Makes the fail-open default visible | All |
| ToolAccessDeniedError | Policy denial surfaced to the LLM with a configurable message | All |
| Tool approval | Human approval of tool calls by name pattern; every failure path denies | All |
| System One approval | `systemOneApprovalHandler` (`shyftlabs-continuum-ts/agent/system-one-approval`): a classifier auto-approves only clearly low-risk tool calls, behind a tool allow-list and a data-label rule; everything else goes to a person. Each System One call is checked against `system_one:<egress>:<backend>:<model>`. See [system-one.md](system-one.md) | All |
| Data sensitivity labels | Taint labels (e.g. `pii`, `phi`) on `RunContext.dataLabels` propagate forward through a run and are matched as extra policy subjects by `PolicyStore`. They gate access only when you configure a policy: add a **deny** `AccessPolicy` for the label as subject; with no policy store configured they have no effect. Enforced **end-to-end** across six sinks: model routing (`llm:<model>`), tool calls (`tool:<name>`), long-term memory (`memory:<scope>`), telemetry, session persistence, and the decision trace. Labels come only from declared producers (`toolDataLabels`, memory `scopeDataLabels`, run-level `dataLabels`, or `ctx.taint()`); the SDK ships no PII detector. | All |
| Input sanitization | Injection detection at the system boundary | All |
| Secret utilities | Utilities for safe handling of secrets and credentials (`maskValue`, `redactDict`, secrets guard) | All |

---

## Memory

| Feature | Description | Runtime |
| --- | --- | --- |
| Long-term memory | Semantic vector search backed by mem0 (`mem0ai` npm, `shyftlabs-continuum-ts/memory-mem0`) + Qdrant or Milvus (configurable; default Milvus); one collection can be shared with Python | Node |
| Memory scopes | `USER`, `AGENT`, `SHARED`, `CONVERSATION` | All |
| Memory isolation levels | Configurable per deployment for multi-tenant safety | All |
| Custom extraction prompt | Override mem0's fact extraction with a domain-specific prompt | Node |
| Pre-store filter | Function that gates each fact before it is stored (TS: rejected facts are never written) | Node |
| On-stored callback | Fires after facts are committed to the vector store | Node |
| Broadcast learnings | Agent shares important facts to specific other agents | Node |
| Importance scoring | LLM assigns a 0–1 importance score at store time; blended with semantic similarity at retrieval | Node |
| Time-weighted decay | Recent memories get a relevance boost; old, low-importance memories can be pruned | Node |
| Entity memory | Named entity extraction and tagging (people, orgs, products) for accurate reference resolution | Node |
| User knowledge profiles | Structured per-user profile (preferences, employer, expertise) built and updated across sessions | Node |
| Short-term session memory | Conversation history per session stored in Redis, byte-compatible with Python (`shyftlabs-continuum-ts/session-redis`; Upstash REST on edge) | ioredis: Node, Bun; Upstash: All |
| Session history turns | Configurable number of turns to load from Redis into each run | All |
| Tool context state | Per-MCP-server session variables (e.g. `session_id`) persisted across turns | All |

---

## Context Management

| Feature | Description | Runtime |
| --- | --- | --- |
| Per-model context window tracking | Knows token limits for all major models | All |
| Progressive context manager | Proactive summarization before hitting the context limit | All |
| Compression strategies | `summarize_old`, `truncate_oldest`, `smart` (try summarize, fall back to truncate) | All |
| Async summarization | Non-blocking context compression | All |
| Headroom compression (optional) | Per-turn, cache-friendly compression of bulky tool output; sits in front of the summarizer. TS: sidecar mode only (`HEADROOM_MODE=endpoint`) | All |
| RAG context injection | `ragContext` field injected after conversation history | All |
| requireContext | Skip the LLM and return a no-knowledge message when no RAG context is found | All |
| retrievalTopK / rerankEnabled | Hints for downstream RAG retrieval pipelines | All |

---

## Observability

| Feature | Description | Runtime |
| --- | --- | --- |
| Langfuse tracing | Traces, spans, generation spans, token usage, latency: all sent to Langfuse (`langfuse` npm v3) | All |
| `traceTool()` wrapper | Automatic span creation around tool calls (Python `@trace_tool`) | All |
| `traceAgent()` wrapper | Automatic span creation around agent runs (Python `@trace_agent`) | All |
| `observe()` wrapper | General-purpose span wrapper for any function: `observe({ name })(fn)`, or as a TC39 method decorator (Python `@observe`) | All |
| Metrics collector | Latency, token counts, tool call counts | All |
| Error reporter | Structured error reporting with context (`reportError`, `reportException`) | All |
| Token usage tracking | Per-model breakdown across multi-agent runs | All |
| ToolExecutionSummary | Lightweight per-turn summary (tools used, latencies, errors) stored as session metadata | All |
| Run artifacts | Per-run tool call audit trail returned in `AgentResponse` | All |
| Log redaction | `logContent()` / `logId()` with `LOG_PROMPT_CONTENT`; a Biome rule forbids template literals in log calls | All |

---

## Evaluation

| Feature | Description | Runtime |
| --- | --- | --- |
| EvaluatorAgent | LLM-as-judge with configurable criteria (correctness, conciseness, etc.) | All |
| EvalCase / EvalResult | Structured types for test cases and results (snake_case fields, shared with Python and Langfuse) | All |
| deepeval integration | `DeepEvalEvaluator` (`shyftlabs-continuum-ts/evaluation/deepeval`): optional (`npm install deepeval`) | Node |
| RAGAS integration | `RagasEvaluator` (`shyftlabs-continuum-ts/evaluation/ragas`): RAG quality metrics rebuilt on the deepeval metrics (no JS RAGAS exists; scores differ from Python RAGAS) | Node |
| LangfuseDatasetClient | Manage golden datasets in Langfuse for regression testing | All |
| Golden dataset builder | Tooling to build and export eval datasets from production traces | N/B/D |

---

## Lifecycle & Infrastructure

| Feature | Description | Runtime |
| --- | --- | --- |
| OrchestratorLifecycle | Eager connection verification, graceful shutdown, signal handlers (`SIGTERM`, `SIGINT`) | N/B/D |
| Health checks | Per-dependency health status: Redis, vector store, LLM, Langfuse, Temporal, session persistence | N/B/D |
| Dependency injection container | `Container` wires all clients; every component overridable for testing | All |
| Configuration validation | Checks required env vars at startup based on which features are enabled | All |
| Connectors | One interface and registry for Redis, vector store, Temporal and Langfuse (`shyftlabs-continuum-ts/connectors`) | N/B/D |
| CLI | `continuum up/down/status/logs/config-path`, `continuum mcp …` (`shyftlabs-continuum-ts/cli`); same Docker stack as Python | N/B/D |
| Circuit breaker | Opens after N failures, cools down before accepting new calls | All |
| Retry logic | Configurable retry count on transient failures | All |

---

## Durable Execution: Temporal (optional)

Requires `shyftlabs-continuum-ts/temporal` and the `@temporalio/*` peers. The payload models (`shyftlabs-continuum-ts/temporal/types`)
are pure and run anywhere; workflows and workers are Node only.

| Feature | Description | Runtime |
| --- | --- | --- |
| AgentWorkflow / SequentialAgentWorkflow / ParallelAgentWorkflow / LoopAgentWorkflow | Temporal workflow wrappers for long-running agents that survive process crashes; payload JSON identical to Python, so workers can be mixed | Node |
| AgentStep / ParallelStep / ApprovalStep / ConditionalStep / WaitStep | Composable workflow step types | All |
| Human-in-the-loop | `HumanInLoopManager` for approval gating: approve, reject, escalate | Node |
| Auto-approve conditions | Programmatic bypass for known-safe cases | Node |
| Escalation | Configurable escalation handler and timeout when approval is not received | Node |
| Worker manager | Start and stop Temporal workers | Node |
| Agent registry | Named agent lookup for workflow activities | All |

---

## System One (optional)

| Feature | Description | Runtime |
| --- | --- | --- |
| `classify()` | Typed judgements (binary, choice, score) with validated probability distributions, the kill switch and the data-label policy | All |
| Jev / OpenRouter backends | `jev:` and `openrouter:` over `fetch` | All |
| Local NLI backend | `local:` zero-shot NLI through `@huggingface/transformers` | N/B/D |
| Laya backends | `laya:` / `laya-mlx:` are not part of the TypeScript port; the prefixes throw `SystemOneNotConfiguredError` | none |
| Contract suite | `shyftlabs-continuum-ts/system-one/testing` for backend authors | N/B/D |

---

## Source Map

| Layer | Location |
| --- | --- |
| Agent core | `packages/agent/src/` |
| Workflow agents | `packages/agent/src/workflow/` |
| Smart layer (tier routing) | `packages/agent/src/smart-layer/` |
| Handoffs | `packages/agent/src/handoff/` |
| Run state persistence | `packages/agent/src/persistence/` |
| Decision trace | `packages/trace/src/` |
| LLM clients & dispatchers | `packages/llm/src/` |
| Providers | `packages/llm-openai/src/`, `packages/llm-anthropic/src/` |
| Headroom compression | `packages/headroom/src/` |
| Tool execution | `packages/tools/src/` |
| Tool attention | `packages/tools/src/attention/` |
| Security & access control | `packages/core/src/security/` |
| System One classifiers | `packages/system-one/src/` |
| Memory | `packages/memory/src/`, `packages/memory-mem0/src/` |
| Session | `packages/session/src/`, `packages/session-redis/src/` |
| Observability | `packages/observability/src/` |
| Evaluation | `packages/evaluation/src/` |
| Lifecycle & health | `packages/runtime/src/` |
| Connectors | `packages/connectors/src/` |
| Temporal integration | `packages/temporal/src/` |
| CLI | `packages/cli/src/` |
| Settings, logging, exceptions, Python-compatible helpers | `packages/core/src/` |
| Umbrella package | `packages/continuum/src/` |
