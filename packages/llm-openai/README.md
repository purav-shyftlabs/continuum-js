# @shyftlabs/continuum-llm-openai

The OpenAI-family LLM providers of Continuum:

- `OpenAIProvider`: OpenAI and Azure OpenAI, with GPT-5 / o-series parameter handling (static
  detection plus the learned drop-back after an `unsupported_parameter` 400).
- `GatewayProvider`: every model through the Smart Gateway (`SMART_GATEWAY_URL`), `auto/<tier>`
  routing, and the schema-as-forced-tool path for Bedrock.
- `GeminiProvider`: Gemini through its OpenAI-compatible endpoint.
- `timingProbe`: the `CONTINUUM_TIMING_LOG` latency probe, as a wrapping `fetch`.

`openai` (4.x) is a peer dependency. Import the side-effect module to route models through
`getProvider` from `@shyftlabs/continuum-llm`:

```bash
npm install @shyftlabs/continuum-llm @shyftlabs/continuum-llm-openai openai
```

```ts
import "@shyftlabs/continuum-llm-openai/register"; // gemini/, google/, the OpenAI default, the gateway
import { LLMClient, LLMConfig } from "@shyftlabs/continuum-llm";

const llm = new LLMClient({ config: new LLMConfig({ model: "gemini/gemini-2.5-flash" }) });
const res = await llm.chat([{ role: "user", content: "Say hi" }]);
console.log(res.content, res.usage);
```

Notes:

- Every provider takes an optional `fetch`, which the SDK uses for all requests (recorded cassettes
  replay through it).
- `acomplete` and `astream` accept an `AbortSignal` in their per-call options.
- The timing probe is disabled on runtimes without `node:fs`.

Docs: [llm.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/llm.md). Licensed under the Apache License, Version 2.0.
