# @shyftlabs/continuum-system-one

System One classifiers for Continuum (port of `continuum.system_one`): fast, typed judgements that
are not LLMs. A *state* (text or JSON) plus named *questions* (`BinaryQuestion`, `ChoiceQuestion`,
`ScoreQuestion`) produce one validated probability distribution per question.

```bash
npm install @shyftlabs/continuum-system-one
```


```ts
import { BinaryQuestion, classify } from "@shyftlabs/continuum-system-one";

const resp = await classify(
  { tool: "transfer_funds", arguments: { amount: 5_000_000 } },
  { risky: new BinaryQuestion({ instructions: "Would executing this call be risky?" }) },
  { spec: "jev:jev-latest" },
);
resp.binary("risky").probability;
```

`classify()` checks the kill switch (`SYSTEM_ONE_DISABLED`), the run's data-label policy
(`system_one:<egress>:<backend>:<model>`), fills in question kinds a backend lacks (flagged
`filled_in`), batches by `max_questions`, and normalises every distribution.

Backends are chosen by spec prefix (`jev:`, `openrouter:`, `local:`, `laya:`, `laya-mlx:`), by
`registerBackend(prefix, factory)`, or by plugins: `await loadSystemOnePlugins()` reads
`CONTINUUM_SYSTEM_ONE_PLUGINS="prefix=specifier#export,..."` and each direct dependency's
`package.json` `"continuum": { "systemOne": { "<prefix>": "<specifier>#<export>" } }` (the TS form
of Python's `continuum.system_one` entry-point group).

Backends live at subpaths, so the root never pulls in an optional dependency:
`@shyftlabs/continuum-system-one/backends/jev` (`JevClassifier`, `JevOpenRouterClassifier`; `fetch` only, so
they run on edge runtimes). Adapter authors can run the shipped contract suite:

```ts
import type { SystemOneClassifier } from "@shyftlabs/continuum-system-one";
import { defineSystemOneContract } from "@shyftlabs/continuum-system-one/testing";
import { describe } from "vitest";

declare const MyBackend: new (options: { fetch: typeof fetch }) => SystemOneClassifier;
declare const fakeFetch: typeof fetch;

describe("MyBackend", () => {
  defineSystemOneContract({ makeClassifier: () => new MyBackend({ fetch: fakeFetch }) });
});
```

The local NLI backend (`local:`, `@shyftlabs/continuum-system-one/backends/local-nli`) runs zero-shot NLI
through the optional peer `@huggingface/transformers`. Laya is not part of the TypeScript port: the
`laya:` and `laya-mlx:` prefixes throw `SystemOneNotConfiguredError`.


Docs: [system-one.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/system-one.md). Licensed under the Apache License, Version 2.0.
