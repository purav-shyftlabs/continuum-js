# @shyftlabs/continuum-llm-anthropic

The Anthropic LLM provider of Continuum: `AnthropicProvider` calls Claude through `@anthropic-ai/sdk`,
converting Continuum's OpenAI-style messages and tools to Anthropic's format, enforcing output
schemas through forced tool use, and learning (once per process) which models reject an explicit
`temperature`.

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

Notes:

- The provider takes an optional `fetch`, which the SDK uses for all requests (recorded cassettes
  replay through it).
- `acomplete` and `astream` accept an `AbortSignal` in their per-call options.
- The caller's messages are never mutated: when a tool result is merged into a previous user
  message whose content is a list, that list is copied.
- `astream` retries a temperature rejection only before the first chunk is yielded, so no chunk is
  emitted twice.
- Tool-call arguments decode with `JSON.parse`: arguments containing `NaN`/`Infinity` become `{}`
  and integers above 2^53 lose precision.

Docs: [llm.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/llm.md). Licensed under the Apache License, Version 2.0.
