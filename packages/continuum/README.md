# shyftlabs-continuum

The whole Continuum public API in one import (port of the Python `continuum` root package): every
name in Python's `continuum.__all__`, plus the evaluation names. Python functions are camelCase
(`get_agent_registry` → `getAgentRegistry`); classes keep their names.

Wire-compatible with Python continuum 2.1.0.

```bash
npm install shyftlabs-continuum
```

The npm twin of `pip install shyftlabs-continuum`: it depends on every runtime package and on the
SDKs of Python's base install (`openai`, `@anthropic-ai/sdk`, `ioredis`, `mem0ai`,
`@qdrant/js-client-rest`, `langfuse`, `@modelcontextprotocol/sdk`). Importing it starts the runtime
container and registers the OpenAI (default, `gemini/`, `google/`, Smart Gateway) and Anthropic
providers, the "redis" session provider and the "mem0" memory provider, so no other import is needed.
The Python extras stay optional: the `@temporalio/*` peers (`./temporal` below) and `deepeval`.

```ts
import { AgentRunner, BaseAgent, VERSION } from "shyftlabs-continuum";

const agent = new BaseAgent({ name: "hello-agent", instructions: "Be brief.", model: "gpt-4o-mini" });
const response = await new AgentRunner().run(agent, "Hi!");
console.log(VERSION, response.content);
```

## Temporal (`./temporal`)

The root entry imports no `@temporalio/*` package. It exports the pure Temporal names
(`TemporalConfig`, `AgentRegistry`, `getAgentRegistry`, the workflow step and payload models). The
runtime names (`TemporalClient`, `WorkerManager`, `HumanInLoopManager`, `AgentWorkflow`,
`runAgentActivity`, `getTemporalClient`, `getWorkerManager`) live in
`shyftlabs-continuum/temporal`, which needs the optional `@temporalio/*` peers, as Python needs the
`temporal` extra.

TS difference: Python exports the Temporal names from the root when the extra is installed; TS
splits them into a subpath so the root loads whether or not the peers are installed.

See the [main README](https://github.com/shyftlabs/continuum-ts#readme) for docs and examples.


Docs: [README.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/README.md) · [installation.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/installation.md). Licensed under the Apache License, Version 2.0.
