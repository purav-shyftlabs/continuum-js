# Installation & Configuration

Continuum for TypeScript is distributed as `@shyftlabs/continuum-*` packages on npm that share one version.
`shyftlabs-continuum-ts` re-exports the whole public API (Python `import continuum`); the leaf packages
(`shyftlabs-continuum-ts/agent`, `shyftlabs-continuum-ts/llm`, …) can be installed on their own. This doc covers both **library
consumers** (who `npm install` the packages) and **framework contributors** (working in this repository).

---

## 1 · Prerequisites

- **A JavaScript runtime**: Node.js **22.12+** (CI runs Node 22 and 24), Bun 1.2+, or Deno 2.1+
  (through `npm:` specifiers). Everything is ESM-first with CommonJS builds alongside.
- **Docker + Docker Compose**: for Redis, Milvus (default vector store), and (optionally) Langfuse and
  Temporal. `continuum up` starts the bundled stack.
- **An LLM provider key**: by default `OPENAI_API_KEY`, because mem0's default embedder
  (`text-embedding-3-small`) *and* fact-extraction LLM are OpenAI, so it is required at startup *even if*
  you only call Anthropic or Gemini for chat. Avoidable: set `EMBEDDER_PROVIDER` to a non-OpenAI provider
  (e.g. `ollama`, keyless) for embeddings, and route the fact-extraction LLM through the Smart Gateway (a
  bare non-OpenAI `MEMORY_LLM_MODEL` may fail: mem0's fact-extraction is reliably served only by
  OpenAI-family), or set `MEMORY_ENABLED=false`.
- **Contributors only**: pnpm 10 (`corepack enable`) and Python 3.13 with pre-commit (the hooks and the
  conformance suite run the Python SDK in `reference/`).

---

## 2 · Install paths

### As a library (consumer)

```bash
npm install shyftlabs-continuum-ts # npm
pnpm add shyftlabs-continuum-ts # pnpm
bun add shyftlabs-continuum-ts # Bun
deno add npm:shyftlabs-continuum-ts          # Deno

# Optional parts (Python extras), add what you use:
# npm install @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity  # shyftlabs-continuum-ts
# npm install deepeval                                                       # evaluation
```

`shyftlabs-continuum-ts` mirrors `pip install shyftlabs-continuum`: it depends on every runtime package
and on the SDKs of Python's base install (`openai`, `@anthropic-ai/sdk`, `ioredis`, `mem0ai`,
`@qdrant/js-client-rest`, `langfuse`, `@modelcontextprotocol/sdk`), and importing it registers the
OpenAI/Gemini/Smart Gateway and Anthropic providers, the "redis" session provider and the "mem0"
memory provider. No other import is needed:

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";

const response = await new AgentRunner().run(new BaseAgent({ name: "a", instructions: "hi" }), "hello");
```

The Python extras stay optional (the `@temporalio/*` peers, `deepeval`, Milvus, Upstash, local
Hugging Face models). The install is about 150 MB of `node_modules` (`mem0ai` brings `better-sqlite3`,
`@qdrant/js-client-rest` brings `typescript`). For a smaller install, use the scoped packages below
and import each provider's `/register` entry yourself.

While the port is in pre-release, `latest` may not exist yet: install the `alpha` dist-tag
(`npm install shyftlabs-continuum-ts@alpha`) or pin an exact `2.1.0-alpha.N`.

### From source (contributor / development)

```bash
git clone https://github.com/purav-shyftlabs/continuum-js.git
cd continuum-js

corepack enable
pnpm install
cp .env.template .env                      # add OPENAI_API_KEY
pnpm build                                 # tsup: ESM + CJS + .d.ts for every package
pnpm infra:up full                         # Redis · Qdrant · Langfuse · Temporal · Milvus (all tiers)

pnpm test                                  # unit + conformance
```

The Docker dev image (`docker/dev/`) has Node 22 and 24, Bun, Deno and Python 3.13, so you can run the
checks on every runtime; see [`CONTRIBUTING.md`](../CONTRIBUTING.md).

---

## 3 · The packages

```bash
$ npm ls shyftlabs-continuum-ts
└── shyftlabs-continuum-ts@2.1.0-alpha.0
```

Importable as `shyftlabs-continuum-ts`, or from the owning package:

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";
// or: import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";
```

The scoped packages keep their direct dependencies small: `@noble/hashes` (HMAC session ids,
digests), `js-tiktoken` (token counting), `zod-to-json-schema` and `commander` (CLI). `zod` 3
(settings and schemas) is a peer dependency, so the SDK and your own schemas share one copy. In them,
everything that talks to a service is an **optional peer dependency**, installed only when you use it
(`shyftlabs-continuum-ts` installs the base-install ones for you):

| Package | Optional peers | Python extra / dependency it replaces |
|---|---|---|
| `shyftlabs-continuum-ts/llm-openai` | `openai` 4.x | `openai`, `google-genai` (Gemini goes through the OpenAI-compatible endpoint) |
| `shyftlabs-continuum-ts/llm-anthropic` | `@anthropic-ai/sdk` | `anthropic` |
| `shyftlabs-continuum-ts/llm` (`/tokenizer`) | none (`js-tiktoken` built in) | `tiktoken` |
| `shyftlabs-continuum-ts/tools`, `shyftlabs-continuum-ts/cli` | `@modelcontextprotocol/sdk` ≥ 1.20 | `mcp` |
| `shyftlabs-continuum-ts/session-redis` | `ioredis` (Node/Bun) or `@upstash/redis` (edge) | `redis` |
| `shyftlabs-continuum-ts/memory-mem0` | `mem0ai` 3.3.1, `better-sqlite3`, `@qdrant/js-client-rest` 1.18.x | `mem0ai`, `qdrant-client`, `pymilvus` |
| `shyftlabs-continuum-ts/observability`, `shyftlabs-continuum-ts/connectors` | `langfuse` 3.x | `langfuse` < 3 |
| `shyftlabs-continuum-ts/temporal` | `@temporalio/client`, `worker`, `workflow`, `activity` | `[temporal]` |
| `shyftlabs-continuum-ts/evaluation` | `deepeval` 0.9.x | `[eval]` (`deepeval`, `ragas`) |
| `shyftlabs-continuum-ts/system-one` | `@huggingface/transformers` (only for `local:`) | `[embeddings]` / local NLI |
| `shyftlabs-continuum-ts/headroom` | none (talks to the sidecar over `fetch`) | `[headroom-local]` (in-process mode not available) |

Not available in TypeScript: Python's `[laya]` / `[laya-mlx]` System One backends (Laya is outside the
scope of the TypeScript port; the `laya:` and `laya-mlx:` prefixes throw `SystemOneNotConfiguredError`)
and Headroom's in-process mode (`HEADROOM_MODE=local`, a Python library). `[cohere]` embeddings are not
in `mem0ai`.

Install on demand:

```bash
npm install shyftlabs-continuum-ts @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity
```

With the scoped packages, providers register themselves when imported (`shyftlabs-continuum-ts` does
this for you). Do it once, at startup:

```ts
import "shyftlabs-continuum-ts/llm-openai/register"; // OpenAI default, gemini/, google/, the Smart Gateway
import "shyftlabs-continuum-ts/llm-anthropic/register"; // claude-, claude/, anthropic/
import "shyftlabs-continuum-ts/session-redis"; // the "redis" session provider
```

---

## 4 · Environment variables

The env var names, defaults and meanings are **identical to Python's** (the same
[`.env.template`](../.env.template), byte for byte), so one `.env` serves both SDKs. `settings` (from
`shyftlabs-continuum-ts/core`) is a zod-validated object built once, on first import, from `process.env`. Before
that, `.env` in the working directory is loaded with the runtime's built-in `process.loadEnvFile`.

> **TS difference:** `.env` never overrides a variable already set in the environment (as Python's
> `load_dotenv()` with its default `override=False`), and it does **no `${VAR}` interpolation** (python-dotenv
> does). An invalid boolean, number or enum value throws `ConfigurationError` at import. Settings are read
> once per process: restart the process after editing `.env` (`resetSettings()` re-reads them in tests).
> On Deno, reading the environment and `.env` needs `--allow-env` and `--allow-read`.

### LLM provider keys

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY` | OpenAI; **required by default** for mem0's embedder + fact-extraction LLM (avoidable via `EMBEDDER_PROVIDER` + Smart Gateway, or `MEMORY_ENABLED=false`) |
| `OPENAI_ORGANIZATION` | Optional OpenAI organization id |
| `ANTHROPIC_API_KEY` | Anthropic |
| `GEMINI_API_KEY` | Google Gemini |
| `GOOGLE_APPLICATION_CREDENTIALS` | Vertex AI |
| `VERTEX_PROJECT`, `VERTEX_LOCATION` | Vertex AI |
| `AZURE_API_KEY`, `AZURE_API_BASE`, `AZURE_API_VERSION` | Azure OpenAI |

### Default LLM

| Variable | Default | Description |
|---|---|---|
| `DEFAULT_LLM_MODEL` | provider-aware | If unset, the chat default is derived from the configured key: OpenAI → `gpt-4o-mini`, Anthropic → `ANTHROPIC_DEFAULT_MODEL`, Gemini → `GEMINI_DEFAULT_MODEL` (fallback `gpt-4o-mini`). So chat + framework meta-operations need no OpenAI key on an Anthropic-/Gemini-only setup. (The mem0 embedder still defaults to OpenAI; see `EMBEDDER_PROVIDER`.) |
| `ANTHROPIC_DEFAULT_MODEL` | `claude-haiku-4-5` | Default when only an Anthropic key is set |
| `GEMINI_DEFAULT_MODEL` | `gemini/gemini-2.5-flash` | Default when only a Gemini key is set |
| `FALLBACK_LLM_MODEL` | `gemini/gemini-1.5-flash` | Used when the primary fails (and `LLM_ENABLE_FALLBACK=true`) |
| `DEFAULT_LLM_TEMPERATURE` | `0.7` | |
| `DEFAULT_LLM_MAX_TOKENS` | `4096` | |
| `LLM_REQUEST_TIMEOUT` | `60` | Seconds |
| `LLM_MAX_RETRIES` | `3` | |
| `LLM_ENABLE_FALLBACK` | `true` | |

### Memory (mem0 + Qdrant / Milvus)

| Variable | Default | Description |
|---|---|---|
| `MEMORY_ENABLED` | `true` | Master switch |
| `VECTOR_STORE_PROVIDER` | `milvus` | `qdrant` or `milvus` |
| `QDRANT_HOST` | `localhost` | Used when `VECTOR_STORE_PROVIDER=qdrant` |
| `QDRANT_PORT` | `6333` | |
| `QDRANT_API_KEY` | unset | Qdrant Cloud |
| `QDRANT_COLLECTION` | `orchestrator_memories` | |
| `MILVUS_HOST` | `localhost` | Used when `VECTOR_STORE_PROVIDER=milvus` |
| `MILVUS_PORT` | `19530` | |
| `MILVUS_TOKEN` | unset | Zilliz Cloud |
| `MILVUS_COLLECTION` | `orchestrator_memories` | |
| `MEMORY_LLM_MODEL` | `gpt-4o-mini` | LLM for fact extraction |
| `MEMORY_LLM_TEMPERATURE` | `0.1` | |
| `EMBEDDER_PROVIDER` | `openai` | `openai` / `azure_openai` / `huggingface` / `ollama` / `gemini` / `vertexai` / `cohere` (not in `mem0ai`) |
| `EMBEDDER_MODEL` | `text-embedding-3-small` | |
| `EMBEDDING_DIMS` | `1536` | Must match the embedder output |
| `EMBEDDER_API_KEY` | unset | Override env-supplied key |
| `EMBEDDER_API_BASE` | unset | Self-hosted / Azure |
| `MEMORY_HISTORY_DB_PATH` | `~/.orchestrator/memory_history.db` | SQLite history (do not share one file between Python and TS) |
| `MEMORY_ISOLATION` | `user` | `shared` / `user` / `agent` / `conversation` |
| `MEMORY_SEARCH_LIMIT` | `5` | Default top-K |
| `MEMORY_MAX_QUERY_CHARS` | `8000` | Truncate search queries to this many chars before embedding; blank disables |

### Session (Redis)

| Variable | Default | Description |
|---|---|---|
| `SESSION_ENABLED` | `true` | |
| `SESSION_REDIS_HOST` | `localhost` | |
| `SESSION_REDIS_PORT` | `6380` | **6380, not 6379** |
| `SESSION_REDIS_PASSWORD` | unset | |
| `SESSION_REDIS_DB` | `0` | |
| `SESSION_REDIS_SSL` | `false` | |
| `SESSION_TTL_SECONDS` | `604800` | 7 days |
| `SESSION_MAX_MESSAGES` | `1000` | Sliding-window trim above this |
| `SESSION_KEY_PREFIX` | `orchestrator:session` | |

On edge runtimes, `shyftlabs-continuum-ts/session-redis/upstash` reads `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` (see [session.md](session.md)).

### Observability (Langfuse)

| Variable | Default | Description |
|---|---|---|
| `LANGFUSE_ENABLED` | `true` | Set to `false` to disable tracing entirely |
| `LANGFUSE_PUBLIC_KEY` | unset | |
| `LANGFUSE_SECRET_KEY` | unset | |
| `LANGFUSE_HOST` | `http://localhost:3000` | |
| `LANGFUSE_SAMPLE_RATE` | `1.0` | 0.0–1.0 |
| `LANGFUSE_FLUSH_INTERVAL` | `1` | Seconds |
| `LANGFUSE_FLUSH_AT` | `15` | Event-count threshold |
| `LANGFUSE_DEBUG` | `false` | Verbose tracing logs |
| `LANGFUSE_RELEASE` | unset | Tag for releases |
| `ENVIRONMENT` | `development` | Tagged on traces |

### Context management

| Variable | Default | Description |
|---|---|---|
| `CONTEXT_MANAGEMENT_ENABLED` | `true` | |
| `CONTEXT_COMPRESSION_THRESHOLD` | `0.8` | Compress at 80 % of model window |
| `CONTEXT_SUMMARIZATION_MODEL` | `gpt-4o-mini` | |
| `CONTEXT_SUMMARIZATION_TEMPERATURE` | `0.1` | |
| `CONTEXT_SUMMARIZATION_TIMEOUT` | `30` | Seconds |
| `CONTEXT_SUMMARIZATION_MAX_RETRIES` | `2` | |
| `CONTEXT_KEEP_RECENT_MESSAGES` | `10` | Always keep the N most recent |
| `CONTEXT_ENABLE_CACHING` | `true` | |
| `CONTEXT_CACHE_TTL_SECONDS` | `3600` | 1 hour |

### Headroom compression *(optional, sidecar mode)*

Per-turn compression that shrinks bulky tool output before it reaches the model. Off by default; sits in
front of the summarizer above (raises its trigger via `HEADROOM_CONTEXT_THRESHOLD`).

> **TS difference:** only the sidecar works (`HEADROOM_MODE=endpoint`, a `headroom proxy` process). The
> in-process mode wraps a Python library with no JavaScript port: with `HEADROOM_MODE=local` (the default,
> kept for config parity) compression is disabled under `HEADROOM_FAIL_OPEN=true` and throws under
> `false`. `HEADROOM_KOMPRESS_*` are read but ignored.

| Variable | Default | Description |
|---|---|---|
| `HEADROOM_ENABLED` | `false` | Master switch |
| `HEADROOM_MODE` | `local` | `local` (in-process, Python only) or `endpoint` (sidecar) |
| `HEADROOM_FAIL_OPEN` | `true` | On a compression error, forward uncompressed |
| `HEADROOM_TIMEOUT_SECONDS` | `30.0` | Compress timeout |
| `HEADROOM_CONTEXT_THRESHOLD` | `0.92` | Raises the summarizer trigger so it fires only behind Headroom |
| `HEADROOM_API_BASE` | `http://127.0.0.1:8787` | Sidecar URL (endpoint mode; ignored in local) |
| `HEADROOM_API_KEY` | unset | Bearer token, only if the sidecar sets one (endpoint) |
| `HEADROOM_KOMPRESS_LOCAL` | `false` | In-process prose (Kompress ML); Python only |
| `HEADROOM_KOMPRESS_EXECUTION_TIMEOUT_MS` | `5000` | Per-call ML budget (Python only) |

The CCR store is configured on the sidecar through headroom-ai's own env vars: `HEADROOM_CCR_BACKEND`
(`memory` default; set `sqlite` for multi-worker) and `HEADROOM_CCR_SQLITE_PATH`.

### System One *(optional)*

A fast typed-decision classifier that routing, loop termination, quality gates and tool approval can opt
into. Setting a backend enables nothing by itself. See [system-one.md](system-one.md).

| Variable | Default | Description |
|---|---|---|
| `SYSTEM_ONE_BACKEND` | unset | Default backend spec, e.g. `openrouter:typesafe/jev-1.13` |
| `SYSTEM_ONE_DISABLED` | `false` | Kill switch: every opted-in seam returns to its previous behaviour |
| `SYSTEM_ONE_TIMEOUT_SECONDS` | `10.0` | Per backend call |
| `TYPESAFE_API_KEY` | unset | The `jev:` backend |
| `TYPESAFE_BASE_URL` | `https://api.typesafe.ai` | |
| `OPENROUTER_API_KEY` | unset | The `openrouter:` backend |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api` | |

### Temporal *(optional, requires `shyftlabs-continuum-ts/temporal` and the `@temporalio/*` peers)*

| Variable | Default | Description |
|---|---|---|
| `TEMPORAL_ENABLED` | `false` | |
| `TEMPORAL_HOST` | `localhost:7233` | |
| `TEMPORAL_NAMESPACE` | `default` | |
| `TEMPORAL_TASK_QUEUE` | `orchestrator-agents` | |
| `TEMPORAL_ENABLE_HUMAN_IN_LOOP` | `true` | |
| `TEMPORAL_APPROVAL_TIMEOUT_SECONDS` | `86400` | 24 h |
| `TEMPORAL_WORKFLOW_EXECUTION_TIMEOUT` | `604800` | 7 days |
| `TEMPORAL_ACTIVITY_START_TO_CLOSE_TIMEOUT` | `300` | 5 min |
| `TEMPORAL_ACTIVITY_RETRY_MAX_ATTEMPTS` | `3` | |

### Lifecycle / logging

| Variable | Default | Description |
|---|---|---|
| `SHARED_SERVICES_ENABLED` | `true` | If `true`, `container.shutdown()` does not close Redis or flush Langfuse |
| `LOG_LEVEL` | `INFO` | `DEBUG` / `INFO` / `WARNING` / `ERROR` / `CRITICAL` (TS also accepts `WARN` / `FATAL`) |
| `LOG_PROMPT_CONTENT` | `false` | Whether log lines may carry the content they describe |

### `LOG_PROMPT_CONTENT`

Off, a log line says which agent, which tool, and how much, not what. The `FINAL PROMPT` line still
appears, with `<1843 chars>` where the prompt was:

```
===== FINAL PROMPT [clinic] =====
<1843 chars>
========================
```

On, you get the assembled prompt itself: the system instructions, the retrieved memories, the session
history, the RAG context and the user's input. That is the whole point when you are debugging why an
agent ignored a memory or a RAG chunk, and the reason to keep it off anywhere the logs are shipped off
the machine.

It is enforced by `PromptContentFilter` in `shyftlabs-continuum-ts/core`, which sits on the handlers rather than in
the call sites, so one rule covers every `continuum.*` logger. The rule itself is narrow and worth
knowing before you add a log line:

- an argument wrapped in `logContent()` or `logId()` is withheld
- **nothing else is**: in particular, content built into the message by a template literal is not
  withheld, because by the time the logger sees it the message is one finished string and the structure
  can no longer be told from the data

A length threshold sat here briefly in Python and was removed. It was wrong in both directions: 46
characters of PHI passed it, while a 65-character pasteable `continuum mcp diff … --pins PATH` command did
not. Length does not distinguish a medical note from a file path.

### Adding a log line

Pass values as arguments, never as a template literal:

```ts
import { getLogger, logContent } from "shyftlabs-continuum-ts/core";

const logger = getLogger("continuum.my_module");
const toolName = "lookup_order";
const result = { status: "shipped" };

logger.info("TOOL RESULT: %s -> %s", toolName, logContent(result));
//                                   └ label ┘  └── content ───┘
```

**Biome enforces the shape.** The GritQL plugin `tools/biome/no-template-in-log.grit` (the counterpart
of ruff `G004`) runs on every file, with no exemption, so a template literal as a log message fails
lint. That is not a style preference here: a template-literal site cannot be redacted at all, and the
rule is what stops new ones appearing.

Then decide, per value, what it is. The question is not *"does this look sensitive?"* but *"whose data
is it?"*:

| value | wrapper |
|---|---|
| a prompt, a memory, a tool argument or result, model output | `logContent()` |
| `user_id`, `session_id`, `memory_id`, an approver's name | `logId()` |
| agent and tool names, tool parameter schemas, model ids, counts, `trace_id`, paths, commands | bare |

**Exceptions stay bare**: an exception's text is the system's account of what failed, and it is usually
what the line exists to show. The exception to that is an error that quotes its input. A zod
`ZodError` prints the offending path and value, so input-validation and structured-output errors are
wrapped in `logContent()`. The test is the same: does the text contain someone's data?

One deliberate exception, in the Temporal agent workflow: an unauthorized tool-approval attempt names
the actor rather than pseudonymising them, because identifying them is what a security audit line is for.
The same line withholds the approver roster: not for privacy, but because publishing who *could* have
approved, on the line that fires when someone is probing the gate, hands over the list of people to
impersonate.

Pass the whole value, no `.slice(0, 200)`. Truncating at the call site leaks a prefix *and* throws the
rest away; the wrappers give the operator nothing by default and everything when they ask.

The same rules apply to structured fields passed with the log call. Continuum's formatters do not print
extra fields, but third-party handlers that serialise every field on the record would, so wrap them:
`logContent(text)`, never the bare text.

Nothing forces you to wrap. The net for that is the `log-canary*.test.ts` suites (in `agent`, `llm`,
`headroom`, `memory-mem0` and `runtime`), which drive the real paths with a sentinel string and fail by
name when one of them logs it, so a forgotten wrapper is a red build rather than a silent leak. A path
with no canary test has no net, so add one when you add a path.

### Identity: `logId()`

The user's *words* and the user's *identity* are different data and get different treatment:

```ts
import { getLogger, logId } from "shyftlabs-continuum-ts/core";

const logger = getLogger("continuum.my_module");
const sessionId = "c:conv-1:u:alice@clinic.example";

logger.info("Session ready: %s", logId(sessionId));
```

`<31 chars>` would be the wrong redaction for an identifier: every session would render the same and you
could no longer tell whether two lines belong to one user. `logId()` gives a **stable pseudonym**
instead:

```
LOG_PROMPT_CONTENT unset  →  Session ready: id#4f2a9c1e8b3d7a05
LOG_PROMPT_CONTENT=true   →  Session ready: c:conv-1:u:alice@clinic.example
```

The same id renders to the same pseudonym every time (and to the same pseudonym in Python and
TypeScript, given the same secret), so incidents stay groupable while the person stays unidentifiable.

Two consequences for call sites:

- **Pass the id whole, never a prefix.** `logId(sessionId.slice(0, 8))` is the pseudonym of a different
  string, so one session appears under two ids and the lines no longer join. A bare
  `sessionId.slice(0, 8)` is worse: a prefix of an email address.
- **Wrap the value, not its fallback.** Write `x ? logId(x) : "none"`, not `logId(x || "none")`, which
  gives every missing id the same pseudonym, one that looks like a real user.

A mapping is pseudonymised value by value, and its keys are kept, because they name fields rather than
people:

```ts
import { getLogger, logId } from "shyftlabs-continuum-ts/core";

const logger = getLogger("continuum.my_module");
const userId = "alice@clinic.example";
const sid = "c:conv-1:u:alice@clinic.example";

logger.info("Scope: %s", logId({ user_id: userId, session_id: sid }));
// Scope: {'user_id': 'id#4f2a9c1e8b3d7a05', 'session_id': 'id#91c0…'}
```

The `user_id` inside the mapping gets the same pseudonym as `user_id` logged alone, so a scope and a
plain id join up. `null` values stay `null`, and `logId(null)` is `null`.

It is keyed by **`SESSION_ID_SECRET`**. With no secret configured it withholds outright (`<31 chars>`)
rather than falling back to a bare hash: user ids are guessable (an email, a customer number), so an
unkeyed digest of one is reversible with a word list. Correlation is what degrades, not privacy.

This also applies to the `user_id` and `session_id` fields that `JSONFormatter` stamps on **every**
structured line from the logging context. `trace_id` and `span_id` are left whole: Continuum generates
them, they are derived from nobody, and they are the remaining correlation thread.

> **Why `session_id` is identity, not a label.** With `SESSION_HASH_IDS=false` (the default) a session id
> is derived in plaintext from the user id, so it *is* the user id: `c:conv-1:u:alice@clinic.example`.
> Where you can set it, **`SESSION_HASH_IDS=true` is the better fix**: it makes the id opaque at the
> source, so Redis keys and dashboards benefit too, not just the log. `logId()` covers the deployments
> that cannot.

### What this does not cover

Two limits, stated so they are not mistaken for solved:

- **Telemetry.** `redactForTelemetry` withholds a span payload only when a policy denies the run's data
  labels, and the two span call sites pass `maskSecrets: false` deliberately (key matching by substring
  would mask `prompt_tokens`, destroying cost observability). On an unlabelled run, or with no
  `PolicyStore` configured, span content reaches Langfuse in full. Error reports are the exception: their
  `user_id`/`session_id` are pseudonymised.
- **Forgetting still leaks.** Nothing forces a call site to declare its content. The canary tests drive
  the real paths with a sentinel and fail the build when a covered one leaks, but a path without a
  canary test has no net.

> **Replaces `LOG_FULL_PROMPT`.** That Python variable only lifted a 2000-character per-message cap. It
> does not exist in either SDK any more; `LOG_PROMPT_CONTENT=true` is the equivalent.

---

## 5 · Verifying installation

```bash
node -e 'import("shyftlabs-continuum-ts").then((m) => console.log("continuum imports OK", m.VERSION))'
node -e 'import("shyftlabs-continuum-ts/agent").then(() => console.log("agent imports OK"))'
node -e 'import("shyftlabs-continuum-ts/llm-openai/register").then(() => console.log("providers OK"))'
```

Smoke-test with infra:

```bash
npx continuum up
npx continuum status          # container state of the bundled stack
pnpm health                        # from a clone: every dependency through the health checker
```

`pnpm health` (`node scripts/health-check.ts`, the port of Python's `scripts/health_check.py`) prints one
line per dependency (Redis, vector store, Langfuse, LLM) and exits 0 when healthy or degraded, 1 when
unhealthy; `-j` prints JSON with the same keys as Python. A clean `OpenAIError: Missing credentials`
from an agent run means infra is fine but `OPENAI_API_KEY` isn't set (check `.env`, then restart the
process).

---

## 6 · Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Cannot find module '@shyftlabs/continuum-…'` / `ERR_MODULE_NOT_FOUND` | Package not installed in this project | `npm install` it; with pnpm, install it in the workspace package that imports it |
| `No container locator registered: import shyftlabs-continuum-ts/runtime first` | A leaf package needs the global container | `import "shyftlabs-continuum-ts/runtime"` (or import from `shyftlabs-continuum-ts`, which does it) |
| `No provider registered for model '…' and no default set.` | Provider not registered | `import "shyftlabs-continuum-ts/llm-openai/register"` / `"shyftlabs-continuum-ts/llm-anthropic/register"` at startup (or import from `shyftlabs-continuum-ts`, which does it) |
| `No memory providers available` in the log | `shyftlabs-continuum-ts/memory-mem0` not loaded | Install it with `mem0ai`, then `import "shyftlabs-continuum-ts/memory-mem0"`, or use `await MemoryClient.create()` |
| `Failed to initialize mem0: Missing credentials` | mem0's default embedder/LLM are OpenAI | set `OPENAI_API_KEY`, or use `EMBEDDER_PROVIDER` + Smart Gateway, or `MEMORY_ENABLED=false` |
| `Session persistence falling back to non-durable in-memory store` | Redis not running, wrong port, or `shyftlabs-continuum-ts/session-redis` not imported | `continuum status`; check `SESSION_REDIS_PORT=6380`; `import "shyftlabs-continuum-ts/session-redis"` |
| Every Qdrant search fails after upgrading | `mem0ai` 3.3.1 calls `QdrantClient.search()`, removed in `@qdrant/js-client-rest` 1.19 | install `@qdrant/js-client-rest@1.18.x` |
| Vector store collection not found | Stale volume after schema change | `continuum down -v && continuum up` |
| `ERR_REQUIRE_ESM` / top-level `await` is a syntax error | Running examples as CommonJS | Use an ES module (`"type": "module"` or `.mjs`/`.mts`), or wrap the code in an `async` function |
| Types resolve to `any` / "has no exported member" under `moduleResolution: node` | Old resolution ignores `exports` subpaths | Use `"moduleResolution": "nodenext"` or `"bundler"` |
| Deno: `PermissionDenied: Requires env access` or `read access` | Deno sandbox | `deno run --allow-env --allow-read --allow-net …` (`-A` in development) |
| Edge runtime: `node:fs` / `ioredis` / `better-sqlite3` cannot be bundled | A Node-only package on an edge runtime | Use the edge entry points: `shyftlabs-continuum-ts/session-redis/upstash`, the Jev System One backends, `shyftlabs-continuum-ts/core`; keep mem0 and Temporal on Node |
| Imports work but tools never fire | Forgot `await server.connect()` or `await executor.initialize()` | Add the missing `await` (TS `await using` does not connect on entry) |
| `addMessage` type error on `role` | Old API | Pass a `ChatMessage` object (`{ role, content }`), see [`session.md`](session.md) |
| `.env` value ignored | The variable is already set in the shell (`.env` never overrides) | `unset` it, or change it in the shell |
| Node version error during install | Node older than 22.12 | Install Node 22 or 24 (`.nvmrc` in the repo) |
