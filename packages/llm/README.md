# @shyftlabs/continuum-llm

The LLM layer of Continuum (port of `continuum.llm`): `LLMClient` (chat, streaming, structured output,
fallback models, session-aware history), `LLMConfig`, provider routing by model prefix
(`registerProvider`, `getProvider`), the OpenAI-shaped wire types (`ChatMessage`, `ToolCall`,
`LLMResponse`, `StreamChunk`, `Usage`, `ToolDefinition`) with snake_case keys, the LLM error taxonomy,
structured-output helpers, untrusted-content fencing, the priority dispatchers, `ContextWindowManager`
and the progressive context manager (compression strategies). Providers ship separately:
`@shyftlabs/continuum-llm-openai` (OpenAI, Gemini, Smart Gateway) and `@shyftlabs/continuum-llm-anthropic`.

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

Differences from Python: an output schema is a zod object wrapped by
`defineOutputSchema(name, schema)` instead of a Pydantic model class, and `coerceAndValidate`
returns a `[value, error]` tuple. JSON parse error texts come from `JSON.parse`, so they differ from
Python's after the `"response is not valid JSON: "` prefix.

Token counting: import the side-effect entry `@shyftlabs/continuum-llm/tokenizer` (js-tiktoken with Python
tiktoken's model table and split patterns, several MB of rank tables) to get counts equal to
Python's. Without it, `countTokens` uses the chars // 4 estimate Python falls back to when tiktoken
is missing. `getModelLimits` never calls the Gemini model-info API; `getModelLimitsAsync` does, with
the key in the `x-goog-api-key` header instead of the URL.

Docs: [llm.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/llm.md). Licensed under the Apache License, Version 2.0.
