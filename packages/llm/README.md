# @shyftlabs/continuum-llm

The LLM layer of Continuum: `LLMClient` (chat, streaming, structured output, fallback models,
session-aware history), `LLMConfig`, provider routing by model prefix (`registerProvider`,
`getProvider`), the OpenAI-shaped wire types (`ChatMessage`, `ToolCall`, `LLMResponse`,
`StreamChunk`, `Usage`, `ToolDefinition`) with snake_case keys, the LLM error taxonomy,
structured-output helpers, untrusted-content fencing, the priority dispatchers,
`ContextWindowManager` and the progressive context manager (compression strategies). Providers ship
separately: `@shyftlabs/continuum-llm-openai` (OpenAI, Gemini, Smart Gateway) and
`@shyftlabs/continuum-llm-anthropic`.

```bash
npm install @shyftlabs/continuum-llm @shyftlabs/continuum-llm-openai openai zod
```

```ts
import "@shyftlabs/continuum-llm-openai/register";
import { defineOutputSchema, LLMClient, LLMConfig } from "@shyftlabs/continuum-llm";
import { z } from "zod";

const Capital = defineOutputSchema("Capital", z.object({ city: z.string() }));
const llm = new LLMClient();
const res = await llm.chat([{ role: "user", content: "Capital of France?" }], {
  config: new LLMConfig({ model: "gpt-4o-mini", responseFormat: Capital }),
});
console.log(res.content);
```

Notes:

- An output schema is a zod object wrapped by `defineOutputSchema(name, schema)`.
  `coerceAndValidate` returns a `[value, error]` tuple. JSON parse errors read
  `"response is not valid JSON: "` followed by the `JSON.parse` message.
- Token counting: import the side-effect entry `@shyftlabs/continuum-llm/tokenizer` (js-tiktoken with
  the tiktoken model table and split patterns, several MB of rank tables) for exact counts. Without
  it, `countTokens` estimates chars // 4.
- `getModelLimits` never calls the Gemini model-info API; `getModelLimitsAsync` does, with the key in
  the `x-goog-api-key` header.

Docs: [llm.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/llm.md). Licensed under the Apache License, Version 2.0.
