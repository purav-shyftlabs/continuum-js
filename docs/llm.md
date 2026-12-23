# LLM Module

Unified interface for LLM completions across **OpenAI**, **Anthropic**,
and **Google Gemini**. Calls the provider SDKs directly (`openai`,
`@anthropic-ai/sdk`; Gemini through its OpenAI-compatible endpoint). There is
no LiteLLM, in this port or in Python.

What this module gives you:

- A single `LLMClient` with async, streaming, and tool-calling APIs
- Provider routing by model-string prefix
- Automatic structured outputs (JSON mode + zod schemas)
- Proactive context-window compression
- Token-bucket rate limiting
- Automatic Langfuse tracing (every call runs inside an `observe` span)
- Auto-load and auto-save conversation history when a `sessionId` is in scope

> Most application code never touches `LLMClient` directly: `AgentRunner`
> uses it under the hood. Reach for it directly when you need raw
> completions outside the agent abstraction.

Install:

```bash
pnpm add shyftlabs-continuum-ts   # includes the OpenAI (and Gemini) and Anthropic SDKs
```

> **TS difference:** the providers live in their own packages, so
> `shyftlabs-continuum-ts/llm` stays free of SDK dependencies. A provider is routable once
> its `register` entry has been imported (once per process, usually in your
> entry file). The umbrella `shyftlabs-continuum-ts` re-exports `LLMClient`,
> `LLMConfig` and the context-management names.

```ts
import "shyftlabs-continuum-ts/llm-openai/register";      // gpt-*, openai/, azure/, gemini/, google/, Smart Gateway
import "shyftlabs-continuum-ts/llm-anthropic/register";   // claude/, anthropic/, claude-*
```

---

## 1 · Provider routing

`import { getProvider, registerProvider } from "shyftlabs-continuum-ts/llm"`

The router picks a provider purely from the **model string prefix**, in
this order:

| Prefix | Provider | SDK |
|---|---|---|
| `gemini/`, `google/` | `GeminiProvider` | OpenAI SDK against the Gemini OpenAI-compat endpoint (`https://generativelanguage.googleapis.com/v1beta/openai/`) |
| `claude/`, `anthropic/`, or starts with `claude-` | `AnthropicProvider` | Anthropic SDK |
| anything else (`gpt-*`, `azure/...`, `openai/...`, …) | `OpenAIProvider` | OpenAI SDK |

Each provider implements the `ProviderLike` interface (exported from
`shyftlabs-continuum-ts/llm`):

```ts nocheck
interface ProviderLike {
  acomplete(messages, config, tools?, toolChoice?): Promise<LLMResponse>;
  astream(messages, config, tools?, toolChoice?): AsyncIterable<StreamChunk>;
  supportsNativeSchema(): boolean;
}
```

> **TS difference:** Python's sync `complete()` / `stream()` provider methods
> are gone; every call is a Promise or an async iterable.

Register your own backend for a prefix (the longest matching prefix wins):

```ts
import { type ProviderLike, registerProvider } from "shyftlabs-continuum-ts/llm";

declare function makeMyProvider(model: string): ProviderLike;

registerProvider("myco/", (config) => makeMyProvider(config.model));
```

### Smart Gateway (`SMART_GATEWAY_URL`)

When `SMART_GATEWAY_URL` is set, **every** model routes through the Smart
Gateway (the prefix table above is bypassed, and custom `registerProvider()`
entries are shadowed; a one-time warning is logged when that happens). The
gateway is OpenAI-compatible, so the model string must use **the gateway's
own provider ids**, not Continuum's routing prefixes:

- Use `anthropic/…`, `openai/…`, `google/…`, e.g. `anthropic/claude-opus-4-8`.
  Continuum's `claude/…` prefix is **not** a gateway provider id and returns
  `400 model provider is not supported`.
- Provider-qualified names (`anthropic/claude-opus-4-8`) and explicit tiers
  (`auto/<tier>`) pass through **verbatim**: you get exactly that model/tier.
- A **bare** single-segment name (`gpt-4o-mini`) is treated as a routable
  placeholder and replaced with `auto/<tier>` (tier from the router mode); the
  substitution is logged as a `WARNING` so it is never silent.

The gateway provider lives in `shyftlabs-continuum-ts/llm-openai`; importing
`shyftlabs-continuum-ts/llm-openai/register` installs it.

To disable the gateway (direct provider calls), set `SMART_GATEWAY_URL=`
(empty) in your environment: an empty value is falsy, so routing falls back
to the prefix table. Deleting the var from a shell after it was exported is
not enough if it's still exported elsewhere; prefer the empty value.

### Provider quirks (handled for you)

- **Gemini** does not support tools and JSON mode simultaneously: the
  framework auto-disables JSON mode when tools are present.
- **Anthropic** uses a different message format (`system` is a top-level
  parameter, tool results are wrapped in user-role messages): the
  provider transparently translates.
- **Anthropic** requires `max_tokens`: defaults to `4096` if you don't
  set one.

---

## 2 · `LLMClient`

`import { LLMClient } from "shyftlabs-continuum-ts/llm"`

```ts
import { LLMClient, LLMConfig } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient({
  config: new LLMConfig(),   // default LLMConfig() if omitted
  enableLangfuse: true,      // auto-trace every call
});
```

### Async API (primary)

```ts
import { type ChatMessage, LLMClient, type LLMResponse } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const messages: ChatMessage[] = [{ role: "user", content: "Hello" }];

const response: LLMResponse = await client.chat(messages, {
  config: null,          // override the default LLMConfig
  tools: null,           // ToolDefinition[] | plain objects
  toolChoice: null,      // "auto" | "required" | "none" | { function: { name } }
  sessionId: null,       // auto-load history & save messages
  traceMetadata: null,   // forwarded to Langfuse
  autoSession: true,     // set false to skip session integration
});

for await (const chunk of client.chatStream(messages)) {
  if (chunk.content) process.stdout.write(chunk.content);
}
```

### Sync API

> **TS difference:** there is no sync API. JavaScript cannot block on I/O, so
> Python's `chat_sync()` and `chat_stream_sync()` have no counterpart; call
> `chat()` / `chatStream()` and `await` them.

### Aliases (legacy / convenience)

| Alias | Equivalent |
|---|---|
| `complete()` | `chat()` (deprecated; in Python it was `chat_sync()`) |
| `stream()` | `chatStream()` (deprecated; in Python it was `chat_stream_sync()`) |
| `acomplete()` | `chat()` |

### Utility methods

- `await getModelInfo(model?)`: context-window info (`max_tokens`, `max_input_tokens`, `max_output_tokens`, `effective_input_limit`)
- `getSupportedModels(): string[]`: known-good model names
- `countTokens(messages, model?): number`: tiktoken-compatible count (`js-tiktoken`)

### Auto-session behaviour

When `autoSession` is `true` (the default) **and** a `sessionId` is
available (either passed explicitly or set in the trace context), the
client:

1. Loads the conversation history from Redis and prepends it to your
   `messages` list.
2. After the response completes, persists both the user input and the
   assistant output back to the session.

Set `autoSession: false` to opt out of this for a specific call.

---

## 3 · `LLMConfig`

`import { LLMConfig } from "shyftlabs-continuum-ts/llm"`

A class with full provider-agnostic settings. Unset fields take their defaults
from `settings` (the same env vars as Python).

| Field | Type | Default | Notes |
|---|---|---|---|
| `model` | `string` | `settings.defaultLlmModel` | Routes to provider by prefix |
| `fallbackModels` | `string[]` | `[]` | Tried in order if primary fails (when `enableFallback` is true) |
| `temperature` | `number \| null` | `settings.defaultLlmTemperature` | |
| `maxTokens` | `number \| null` | `settings.defaultLlmMaxTokens` | |
| `reasoningEffort` | `"minimal" \| "low" \| "medium" \| "high" \| null` | `null` | TS-only; see [Reasoning effort](#reasoning-effort) |
| `topP` | `number \| null` | `null` | |
| `frequencyPenalty` | `number \| null` | `null` | OpenAI-only |
| `presencePenalty` | `number \| null` | `null` | OpenAI-only |
| `stop` | `string[] \| string \| null` | `null` | Stop sequences |
| `seed` | `number \| null` | `null` | Determinism |
| `timeout` | `number` | `settings.llmRequestTimeout` | Per-attempt seconds (not total). The whole call is hard-bounded at ~`timeout × (maxRetries + 1)` + backoff via an overall deadline. |
| `maxRetries` | `number` | `settings.llmMaxRetries` | SDK-level retries per call (wired into the provider client). Set `0` to make `timeout` a true single-attempt ceiling. |
| `enableFallback` | `boolean` | `settings.llmEnableFallback` | |
| `responseFormat` | `object \| OutputSchema \| null` | `null` | Structured output |
| `jsonMode` | `boolean` | `false` | Simple `json_object` mode |
| `user` | `string \| null` | `null` | Forwarded for billing |
| `metadata` | `Record<string, unknown>` | `{}` | Trace metadata |
| `apiBase` | `string \| null` | `null` | Custom endpoint |
| `apiKey` | `string \| null` | `null` | Override env-supplied key |
| `apiVersion` | `string \| null` | `null` | Azure |
| `customLlmProvider` | `string \| null` | `null` | Override prefix-based routing |
| `rateLimitRpm` | `number \| null` | `null` | Activates token-bucket limiter |
| `cache` | `boolean` | `false` | Provider-side cache hint |
| `cacheTtl` | `number \| null` | `null` | |

### Methods

- `withOverrides(overrides): LLMConfig`: copy with patches
- `LLMConfig.fromAgentConfig(agent): LLMConfig`: derive from a `BaseAgent`, including JSON-mode setup

### Reasoning effort

`reasoningEffort` (on `LLMConfig` or `BaseAgent`, TS-only) sets how hard a reasoning
model thinks. `null` (the default) sends nothing. Any value other than `minimal`, `low`,
`medium`, `high` or `null` throws a `ConfigurationError` when the config or agent is built.

- OpenAI and the Smart Gateway get it as `reasoning_effort`. A model that rejects it
  (a 400 naming `reasoning_effort`) gets a retry without it, remembered for that model only.
- Gemini gets it as `reasoning_effort` too. Gemini's 400 does not name the parameter, so
  any 400 while it is set gets one retry without it; the model is remembered as not taking
  it only when that retry succeeds (otherwise the original error is thrown).
- Anthropic maps it to extended thinking. Models that take a fixed budget (`claude-3-7-sonnet`
  and `claude-{opus,sonnet,haiku}-4`, `-4-0`, `-4-1`, `-4-5`, dated snapshots included) get
  `thinking.budget_tokens`: `minimal` 1024, `low` 2048, `medium` 8192, `high` 16384. If
  `maxTokens` is not above the budget, it is raised to budget + `maxTokens`, capped at the
  model's output limit (32000 for Opus 4 / 4.1, 64000 otherwise). Every other model id,
  future releases included, gets adaptive thinking with `output_config.effort` (`minimal`
  becomes `low`). `temperature` and `top_p` are dropped. Thinking is skipped, with a warning,
  on models without it (Claude 2, Instant and every 3.x but 3.7 Sonnet) and when the request
  forces a tool (Anthropic structured output does); it is skipped silently on budget models in
  the middle of a tool loop (the replayed `tool_use` turn has no thinking block).

### Rate limiting

```ts
import { LLMConfig } from "shyftlabs-continuum-ts/llm";

new LLMConfig({ model: "gpt-4o-mini", rateLimitRpm: 60 }); // ≤ 60 RPM
```

Internally `LLMRateLimiter` does token-bucket math; if the bucket is
empty, `client.chat()` waits until a token frees up. Useful for
respecting tier limits without trial-and-error 429s.

---

## 4 · Types

`import type { ChatMessage, FunctionCall, FunctionDefinition, LLMResponse, StreamChunk, ToolCall, ToolDefinition, Usage } from "shyftlabs-continuum-ts/llm"`

Each type is an interface plus a same-named value with a zod `schema` and
`parse()`. Fields are the wire (snake_case) keys, so the objects serialise
exactly as Python's.

### `ChatMessage`
```ts nocheck
interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool" | "function";
  content?: string | ContentPart[] | null; // parts are TS-only, see below
  name?: string | null;
  tool_calls?: ToolCall[] | null;
  tool_call_id?: string | null;
  function_call?: FunctionCall | null;
}
```

### Multimodal content (TS-only)

A user message's `content` can be a list of parts instead of a string:

```ts
import type { ChatMessage } from "shyftlabs-continuum-ts/llm";

const pdfBase64 = "JVBERi0x"; // base64 file bytes
const msg: ChatMessage = {
  role: "user",
  content: [
    { type: "text", text: "Compare the chart with the report." },
    { type: "image", url: "https://example.com/chart.png", detail: "high" },
    { type: "image", data: "iVBORw0K", media_type: "image/png" }, // base64 (or a data: URL)
    { type: "file", data: pdfBase64, media_type: "application/pdf", filename: "report.pdf" },
  ],
};
```

`runner.run(agent, parts)` and `runner.runStream(agent, parts)` take a bare part list too
and wrap it into one user message.

**Validation.** Parts are checked before anything is sent (in `run`/`runStream`, in
`ChatMessage.parse`, and in each provider), and a bad list throws `InvalidContentPartError`
(an `LLMInvalidRequestError`, code `INVALID_CONTENT_PART`). The message names the part
(`content[1].url`) and never quotes base64. The rules:

- The list is non-empty, every entry is an object with `type` `text`, `image` or `file`, and
  at least one part is media or non-blank text.
- An image has exactly one of `url` or `data`. `url` is `https:`, `http:` or a base64
  `data:` URL (`file:`, `javascript:`, relative paths and the rest are refused). `data` is
  standard padded base64 with no whitespace, or a data URL.
- Image media types: `image/png`, `image/jpeg`, `image/gif`, `image/webp`. File media type:
  `application/pdf`. A data URL's type must match `media_type` when both are given.
- Image and file parts go on user messages only. A list of text parts alone, on any role, is
  passed through as Python passes it.
- Gemini's OpenAI-compatible API documents neither file parts nor remote image URLs, so a
  file part or an http(s) image URL sent to Gemini is refused (send the image as `data`).

**Wire forms.**

- OpenAI and Smart Gateway: `image_url` and `file` parts (`file_data` as a data URL;
  `filename` defaults to `document.pdf`, which OpenAI requires). Gemini uses `image_url`.
- Anthropic: `image` and `document` blocks (base64, or a `url` source for an http(s) image).
  Blank text parts are dropped, since Anthropic rejects an empty text block.

**Where parts go.**

- Token counting counts text parts and charges a flat `IMAGE_TOKEN_ESTIMATE` (765) per
  image and `FILE_TOKEN_ESTIMATE` (1500) per file.
- Context compression keeps the recent messages verbatim, media included. Older messages it
  summarizes reach the summarizer as their text plus one placeholder line per media part
  (`[image image/png 12KB]`), so the summary records that the media was there; the media
  itself is not kept. Truncation drops whole messages, media with them.
- Handoff history summaries and decision-trace queries show media as placeholders. Memory
  extraction and memory search use the text parts only.
- Input sanitization, injection detection and `inputScanners` run on every text part of a
  user part list. Each part is scanned (and may be rewritten) on its own, then the joined
  text once more, so a phrase split across parts is still caught.
- Logs (even with `LOG_PROMPT_CONTENT=true`), headroom previews and Langfuse span inputs and
  outputs show media as placeholders, never base64. Data URLs and base64 runs of 256+
  characters inside logged strings are replaced too.
- Sessions store the message as is, parts included, and load it back through
  `ChatMessage.parse`. Decision-trace checkpoints (`messagesSnapshot`) keep the media too,
  since `fork()` replays them. The Headroom sidecar receives part lists as they are.
- String content never goes through this path: Redis session JSON, traces and events
  stay byte-identical to Python.

### `LLMResponse`
- `id`, `model`, `content`, `role`
- `tool_calls: ToolCall[] | null`
- `function_call: FunctionCall | null`
- `usage: Usage | null`
- `finish_reason: string | null`
- `raw_response: Record<string, unknown> | null`: provider-native payload

### `StreamChunk`
- `id`, `model`, `content`, `role`
- `tool_calls: ToolCall[] | null`
- `finish_reason: string | null`
- `is_finished: boolean`

### `ToolDefinition`
```ts
import type { ToolDefinition } from "shyftlabs-continuum-ts/llm";

const tool: ToolDefinition = {
  type: "function",
  function: { name: "lookup", description: "Look up a record", parameters: { type: "object" } },
};
```

### `Usage`
`prompt_tokens`, `completion_tokens`, `total_tokens`.

---

## 5 · Structured outputs

Three ways to ask for structured output, in increasing strictness:

### 5.1 Plain JSON mode
```ts
import { type ChatMessage, LLMClient, LLMConfig } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const messages: ChatMessage[] = [{ role: "user", content: "Reply in JSON." }];

const config = new LLMConfig({ model: "gpt-4o-mini", jsonMode: true });
const resp = await client.chat(messages, { config });
// resp.content is valid JSON; you parse it.
```

### 5.2 JSON Schema (object)
```ts
import { type ChatMessage, LLMClient, LLMConfig } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const messages: ChatMessage[] = [{ role: "user", content: "Answer briefly." }];

const schema = { type: "object", properties: { answer: { type: "string" } } };
const config = new LLMConfig({
  model: "gpt-4o-mini",
  responseFormat: { type: "json_schema", json_schema: { name: "answer", schema } },
});
const resp = await client.chat(messages, { config });
```

### 5.3 zod schema (recommended)
```ts
import {
  type ChatMessage,
  coerceAndValidate,
  defineOutputSchema,
  LLMClient,
  LLMConfig,
} from "shyftlabs-continuum-ts/llm";
import { z } from "zod";

const client = new LLMClient();
const messages: ChatMessage[] = [{ role: "user", content: "Analyse: great product, slow delivery." }];

const Result = defineOutputSchema(
  "Result",
  z.object({ sentiment: z.string(), confidence: z.number(), topics: z.array(z.string()) }),
);

const config = new LLMConfig({ model: "gpt-4o-mini", responseFormat: Result });
const resp = await client.chat(messages, { config });
const [parsed, error] = coerceAndValidate(resp.content, Result);
```

> **TS difference:** a Pydantic model becomes a named zod object,
> `defineOutputSchema(name, z.object(...))`; the name stands in for the model's
> `__name__` and is what the provider sees. `coerceAndValidate()` replaces
> `Model.model_validate_json()` and returns `[value, null]` or `[null, error]`
> instead of raising. The JSON Schema sent to the provider is the one pydantic
> builds for the equivalent model (field titles, `$defs`, key order), so Python
> and TS send the same `response_format`; an unnamed nested `z.object` is inlined
> (name it with `defineOutputSchema` to get a `$defs` entry).

When using `BaseAgent`, `outputSchema: Result` is the equivalent:
`AgentRunner` parses the response for you and returns it on
`response.structuredOutput`.

### 5.4 How the schema is enforced, per provider

`response_format` is OpenAI's parameter. Providers that cannot accept it are
sent the same requirement in their own dialect, so a schema means the same
thing everywhere:

| Provider | How the schema travels |
|---|---|
| OpenAI | `response_format: json_schema`: constrains decoding |
| Gemini | the same, via its OpenAI-compatible endpoint |
| Anthropic | a forced tool call whose `input_schema` is your schema |
| Bedrock (through the gateway) | a forced tool call: the gateway's Converse translation has no `response_format` entry, so a schema sent that way never reaches AWS |

Anything else falls back to the universal floor: the shape is described in the
prompt and parsed back out of the reply, with retries. That is weaker (retried,
not prevented), so every call logs which of the two applies.

Two cases keep the prompt floor even on a provider that could enforce:

- **The agent has tools.** Forcing the synthetic tool would take the caller's
  own tools off the table.
- **Streaming.** A forced tool streams tool-call deltas and no text.

The gateway's forced-tool path applies only to a model pinned as
`bedrock/…`. With `auto/<tier>` the gateway picks the model *after* the request
is built, so the target provider is unknowable in advance.

### Capability checks

```ts
import { supportsToolsWithJsonMode } from "shyftlabs-continuum-ts/llm";

supportsToolsWithJsonMode("gemini/gemini-2.5-flash"); // false
```

- `supportsToolsWithJsonMode(model, customLlmProvider?)`: `false` for Gemini and Vertex (mutually exclusive features).
- `provider.supportsNativeSchema()`: whether that provider can enforce a schema at all. Ask the provider; there are no model-name allowlists.

---

## 6 · Context window management

`import { ContextWindowManager, getContextWindowManager, ModelLimits, TruncationStrategy } from "shyftlabs-continuum-ts/llm"`

### `ContextWindowManager`

Hardcoded limits per model. Usage:

```ts
import { getContextWindowManager, TruncationStrategy } from "shyftlabs-continuum-ts/llm";

const messages = [{ role: "user", content: "Hello" }];
const mgr = getContextWindowManager();
const limits = mgr.getModelLimits("gpt-4o-mini");          // ModelLimits
mgr.countTokens(messages, "gpt-4o-mini");                   // number
mgr.willExceedLimit(messages, "gpt-4o-mini");               // boolean
const [truncated, result] = mgr.truncateMessages(messages, "gpt-4o-mini", TruncationStrategy.SMART);
```

Strategies: `OLDEST_FIRST`, `KEEP_SYSTEM_AND_RECENT`, `SMART`, `NONE`.

Built-in limits include GPT-4o (128K), Claude Sonnet/Opus/Haiku (200K),
Gemini 2.5 family (1M), older Gemini Pro (32K), GPT-3.5 (16K), GPT-4
(8K). 25% of the window is reserved for the response by default
(`responseBufferPercent = 0.25`).

> **TS difference:** token counts come from `js-tiktoken` with tiktoken's own
> split patterns, so they match Python's counts. The rank tables are several MB
> and live in the separate entry `shyftlabs-continuum-ts/llm/tokenizer`, which `LLMClient`
> loads for you. Using `ContextWindowManager` without `LLMClient`? Add
> `import "shyftlabs-continuum-ts/llm/tokenizer"`, or counts fall back to a `chars / 4`
> estimate.

### Proactive compression: `ProgressiveContextManager`

`import { CompressionResult, CompressionStrategy, ContextManagementConfig, getProgressiveContextManager, ProgressiveContextManager } from "shyftlabs-continuum-ts/llm"`

The agent runner automatically calls `compressIfNeeded()` before each
LLM call when context approaches the threshold.

```ts
import {
  CompressionStrategy,
  ContextManagementConfig,
  getProgressiveContextManager,
} from "shyftlabs-continuum-ts/llm";

const cfg = new ContextManagementConfig({
  enabled: true,
  compressionThreshold: 0.8,           // at 80% of window
  summarizationModel: "gpt-4o-mini",
  summarizationTemperature: 0.1,
  summarizationTimeout: 30,
  summarizationMaxRetries: 2,
  summarizationMaxTokens: null,        // null = DEFAULT_LLM_MAX_TOKENS
  keepRecentMessages: 10,
  compressionStrategy: CompressionStrategy.SMART, // SUMMARIZE_OLD | TRUNCATE_OLDEST | SMART
  enableCaching: true,
  cacheTtlSeconds: 3600,
});

const messages = [{ role: "user", content: "Hello" }];
const mgr = getProgressiveContextManager(cfg);
const [newMessages, result] = await mgr.compressIfNeeded(messages, "gpt-4o-mini");
```

`CompressionResult` reports `originalTokenCount`, `compressedTokenCount`,
`wasCompressed`, `strategyUsed`, `compressionRatio`, `latencyMs`,
`cacheHit`, etc.; `toDict()` gives the snake_case wire form.

To override per-agent: set `agent.config.contextManagement = cfg`.

### Headroom compression (optional)

Headroom is an optional, **per-turn** compression engine that shrinks
bulky tool output (logs, tables, search / RAG dumps, prose) *before*
it reaches the model, and collapses stale or redundant file reads.
Unlike the summarizer above, it never rewrites earlier messages, so the
provider's prompt cache stays warm. It compresses tool results (and,
opt-in, assistant text); system and user messages are left intact. Off
by default.

It **complements** the `ProgressiveContextManager` rather than replacing
it: Headroom runs every turn (cheap, cache-friendly), while
`HEADROOM_CONTEXT_THRESHOLD` (default `0.92`) raises the summarizer's
trigger so the heavier, history-rewriting summarizer fires only as a
last resort behind Headroom.

Two modes via `HEADROOM_MODE`:

- **`local`** (default in Python): in-process. Not available in TS (see below).
- **`endpoint`**: HTTP to a `headroom proxy` sidecar (one engine serves
  many workers); set `HEADROOM_MODE=endpoint` + `HEADROOM_API_BASE`.

Enable with `HEADROOM_ENABLED=true` and `pnpm add shyftlabs-continuum-ts`
(`LLMClient` loads it on demand). See [`installation.md`](installation.md) for the full
`HEADROOM_*` env-var reference, and `docs/index.html` (Run Agents → Headroom
Compression) for the sidecar walkthrough and the transform reference.

> **TS difference:** the Headroom library is Python-only, so the TS port
> supports only `HEADROOM_MODE=endpoint`. With `local`, compression is disabled
> with a warning under `HEADROOM_FAIL_OPEN=true` (the default) and raises when
> it is `false`. Run the sidecar and use `endpoint`.

---

## 7 · Tracing & callbacks

`import { clearTraceContext, flushLangfuse, getLangfuseCallback, getLangfuseMetadata, getTraceContext, LangfuseTraceContext, setTraceContext, setupLangfuse, shutdownLangfuse, withTraceContext } from "shyftlabs-continuum-ts/llm"`

Every LLM call is wrapped in an `observe({ name: "llm_chat" })` span and
automatically nests under any active span. To explicitly scope a series
of calls to a single trace:

```ts
import { type ChatMessage, LLMClient, withTraceContext } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const messagesA: ChatMessage[] = [{ role: "user", content: "First" }];
const messagesB: ChatMessage[] = [{ role: "user", content: "Second" }];

await withTraceContext({ traceId: "my-trace-id" }, async () => {
  const a = await client.chat(messagesA);
  const b = await client.chat(messagesB);
});
```

`LangfuseTraceContext` wraps a higher-level Langfuse trace:

```ts
import { LangfuseTraceContext } from "shyftlabs-continuum-ts/llm";

const ctx = new LangfuseTraceContext("customer-support-flow", {
  userId: "u1",
  sessionId: "s1",
  metadata: { tier: "pro" },
}).enter();
try {
  // ...LLM calls here are grouped under the trace
} finally {
  ctx.exit();
}
```

> **TS difference:** Python's `with trace_context(...)` becomes
> `withTraceContext(options, fn)`, which runs `fn` (sync or async) with the
> context set and restores the previous values afterwards. The context lives in
> AsyncLocalStorage (see [core.md §5](core.md#5--execution-context)), so it follows `await` and `Promise.all`
> the way `contextvars` follow `await` and `asyncio.gather`.
> `LangfuseTraceContext` uses `enter()` / `exit(error?)` in place of `with`.

`flushLangfuse()` and `shutdownLangfuse()` are normally handled by
`OrchestratorLifecycle.shutdown()`: call them yourself only if you
manage observability outside the lifecycle manager.

---

## 8 · Exception hierarchy

`import { LLMAuthenticationError, LLMContentFilterError, LLMContextLengthError, LLMError, LLMFallbackExhaustedError, LLMInvalidRequestError, LLMRateLimitError, LLMServiceUnavailableError, LLMStreamingError, LLMTimeoutError, LLMToolCallError } from "shyftlabs-continuum-ts/llm"`

Each provider maps native SDK exceptions into this hierarchy, so your
error-handling code is provider-agnostic. Error codes and messages are the
same strings as in Python.

```ts
import { type ChatMessage, LLMClient, LLMRateLimitError } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const messages: ChatMessage[] = [{ role: "user", content: "Hello" }];

try {
  await client.chat(messages);
} catch (e) {
  if (e instanceof LLMRateLimitError) {
    // back off and retry later
  } else {
    throw e;
  }
}
```

---

## 9 · Examples

### 9.1 Direct chat (no agent)

```ts
import "shyftlabs-continuum-ts/llm-openai/register";
import { LLMClient, LLMConfig } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const resp = await client.chat([{ role: "user", content: "Capital of France?" }], {
  config: new LLMConfig({ model: "gpt-4o-mini", temperature: 0.1 }),
});
console.log(resp.content, "-", resp.usage?.total_tokens, "tokens");
```

### 9.2 Tool calling

```ts
import { type ChatMessage, LLMClient, type ToolDefinition } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const messages: ChatMessage[] = [{ role: "user", content: "Weather in Paris?" }];

const tools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get current weather for a city",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
];

const resp = await client.chat(messages, { tools, toolChoice: "auto" });
for (const tc of resp.tool_calls ?? []) {
  console.log(tc.function.name, tc.function.arguments);
}
```

### 9.3 Streaming

```ts
import { type ChatMessage, LLMClient } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const messages: ChatMessage[] = [{ role: "user", content: "Tell me a story." }];

for await (const chunk of client.chatStream(messages)) {
  if (chunk.content) process.stdout.write(chunk.content);
  if (chunk.is_finished) process.stdout.write("\n");
}
```

### 9.4 Per-call rate limit

```ts
import { LLMClient, LLMConfig } from "shyftlabs-continuum-ts/llm";

const client = new LLMClient();
const bigBatch = ["one", "two", "three"];

const cfg = new LLMConfig({ model: "gpt-4o-mini", rateLimitRpm: 10 });
for (const prompt of bigBatch) {
  await client.chat([{ role: "user", content: prompt }], { config: cfg });
}
```

---

## 10 · Gotchas

- **No provider registered, no call.** `shyftlabs-continuum-ts/llm` ships no provider.
  Import `shyftlabs-continuum-ts/llm-openai/register` (and `shyftlabs-continuum-ts/llm-anthropic/register`
  for Claude) once at startup, and install the matching SDK peer (`openai`,
  `@anthropic-ai/sdk`). This replaces Python's "no LiteLLM imports anywhere":
  use `LLMClient`, or call the provider SDKs directly if you must.
- **`OPENAI_API_KEY` is required by default** even when using Anthropic or
  Gemini, because mem0's default embedder *and* fact-extraction LLM are
  OpenAI. To avoid it, switch `EMBEDDER_PROVIDER` to non-OpenAI for embeddings
  and route memory's LLM through the Smart Gateway (mem0's fact-extraction call
  shape is reliably accepted only by OpenAI-family, so a bare non-OpenAI
  `MEMORY_LLM_MODEL` may `400`), or disable long-term memory: see
  [`memory.md`](memory.md).
- **Anthropic + JSON mode**: Claude has no native `response_format`, so a
  schema is sent as a forced tool call instead (see 5.4): you get the same
  guarantee, and `resp.content` still holds the JSON. Bare `jsonMode: true`
  names no shape, so it stays a system-prompt instruction.
- **Gemini + tools + JSON**: not supported simultaneously; the framework
  drops `jsonMode` automatically when `tools` are present.
- **`sessionId` in `chat()`** triggers automatic Redis history loading
  *and* persistence. Pass `autoSession: false` if you want to manage
  history yourself.
- **No sync API.** `complete()` and `stream()` exist only as deprecated
  aliases of `chat()` and `chatStream()`; they return a Promise and an async
  iterable, not a value.
- **Wire fields stay snake_case.** `LLMResponse`, `StreamChunk` and
  `ChatMessage` use the Python keys (`tool_calls`, `finish_reason`,
  `is_finished`), so they round-trip through Redis and traces unchanged; the
  client and config APIs are camelCase.
