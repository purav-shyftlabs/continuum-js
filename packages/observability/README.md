# @shyftlabs/continuum-observability

Observability for Continuum agents (port of `continuum.observability`): `ObservabilityConfig`
(`LANGFUSE_*` / `ENVIRONMENT` settings), `redactForTelemetry` (data-label deny gate plus secret
masking), the `ObservabilityProvider` interface, `ProviderRegistry` and the Langfuse provider.
Subpaths: `@shyftlabs/continuum-observability/providers`, `/data-redaction`.

```bash
npm install @shyftlabs/continuum-observability langfuse
```

```ts
import { observe } from "@shyftlabs/continuum-observability";

const lookupOrder = observe({ name: "lookup_order" })(async (orderId: string) => {
  return { orderId, status: "shipped" };
});
console.log(await lookupOrder("A-1")); // traced as a span when LANGFUSE_ENABLED=true
```

`observe()`, `traceTool()` and `traceAgent()` are higher-order wrappers (Python decorators); they also
work as TC39 method decorators. Also exported: `TracingManager`, `Trace`, `Span`, `GenerationSpan`,
`MetricsCollector`, `ErrorReporter`, `reportError`, `reportException`.


Langfuse uses the optional peer `langfuse` (npm v3, the low-level client that mirrors Python v2).
It is imported asynchronously when the module loads; `await ensureLangfuseLoaded()` before creating
a `LangfuseClient` if it may run first.

Differences from Python: `flush()`, `shutdown()` and the prompt and dataset methods return
promises; `authCheck()` is async and calls `GET /api/public/projects` directly; the config does not
coerce strings (`"true"`, `"3"`) the way pydantic does.


Docs: [observability.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/observability.md). Licensed under the Apache License, Version 2.0.
