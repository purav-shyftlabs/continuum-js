# @shyftlabs/continuum-llm-anthropic

The Anthropic LLM provider of Continuum (port of `continuum.llm.providers.anthropic_provider`):
`AnthropicProvider` calls Claude through `@anthropic-ai/sdk`, converting Continuum's OpenAI-style
messages and tools to Anthropic's format, enforcing output schemas through forced tool use, and
learning (once per process) which models reject an explicit `temperature`.

`@anthropic-ai/sdk` is a peer dependency. Import the side-effect module to route `claude/`,
`anthropic/` and `claude-` models through `getProvider` from `@shyftlabs/continuum-llm`:

```bash
npm install @shyftlabs/continuum-llm @shyftlabs/continuum-llm-anthropic @anthropic-ai/sdk
```

```ts
import "@shyftlabs/continuum-llm-anthropic/register";
import { LLMClient, LLMConfig } from "@shyftlabs/continuum-llm";

const llm = new LLMClient({ config: new LLMConfig({ model: "claude-haiku-4-5" }) });
const res = await llm.chat([{ role: "user", content: "Say hi" }]);
console.log(res.content);
```

The provider takes an optional `fetch`, which the SDK uses for all requests (recorded cassettes
replay through it). Differences from Python: the sync `complete`/`stream` methods are gone
(`acomplete`/`astream` remain), the per-call options accept an `AbortSignal`, and when a tool result
is merged into a previous user message whose content is a list, that list is copied instead of
being appended to in place (the caller's message is never mutated; the request is the same). `astream`
retries a temperature rejection only before the first chunk is yielded (Python retries even after
chunks, which would emit them twice). Tool-call arguments decode with `JSON.parse`, so arguments
containing `NaN`/`Infinity` become `{}` (Python decodes them) and integers above 2^53 lose precision.


Docs: [llm.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/llm.md). Licensed under the Apache License, Version 2.0.
