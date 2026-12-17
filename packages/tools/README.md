# @shyftlabs/continuum-tools

The tool layer of Continuum: the MCP servers (`MCPServerStdio`,
`MCPServerSse`, `MCPServerStreamableHttp`, and the in-process `MCPServerFunction` with `functionTool` /
`zodToToolSchema`), `ToolExecutor` (parallel calls, rate limiting, timeouts, tool approval, context
capture and injection), `MCPUtil`, tool attention (`ToolAttentionConfig`), the tool error hierarchy,
artifacts (`MCPToolArtifact`, `RunArtifacts`), tool-context variables and state
(`ToolContextConfig`, `ToolContextState`), trust configuration (`ToolTrustConfig`,
`ToolChangeEvent`), tool filters, schema normalisation (`normalizeSchemaForLlm`) and argument
validation (`validateArgumentsAgainstSchema`), provider-valid tool naming
(`buildNamespacedToolName`), catalogue hardening (`cleanTool`, `toolDigest`) and tool-catalogue
pinning (`snapshotToolDigests`, `diffCatalogs`, `loadPins`, `savePins`, `approveTools`,
`renameServer`, `reviewServer`).

```bash
npm install @shyftlabs/continuum-tools @modelcontextprotocol/sdk zod
```

```ts
import { functionTool, MCPServerFunction, MCPServerStdio } from "@shyftlabs/continuum-tools";
import { z } from "zod";

const add = functionTool((args) => Number(args.a) + Number(args.b), {
  name: "add",
  description: "Add two numbers",
  schema: z.object({ a: z.number(), b: z.number() }),
});
const math = new MCPServerFunction("math", [add]);
const files = new MCPServerStdio({ command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] });
await files.connect(); // then: new BaseAgent({ mcpServers: [math, files], ... })
```

Subpath exports: `@shyftlabs/continuum-tools/exceptions`, `/types`, `/schema`, `/naming`, `/hardening`,
`/pinning` (pure review helpers, edge-safe) and `/pinning-fs` (pin-file I/O, Node/Bun/Deno).

Notes:

- `toolDigest` digests the exact wire text: the stdio, SSE and streamable HTTP servers re-read each
  tools/list `inputSchema` from the response text, so integral floats (`1.0`) and integers beyond
  2**53 digest exactly; the tool the model sees keeps plain JS numbers. A schema built in JS
  (`MCPServerFunction`, hand-made tools) has no integral floats to keep.
- `validateArgumentsAgainstSchema` accepts `3.0` for `"integer"` (JS has one number type).
- `ToolChangeEvent` truthiness is `hasChanges()`; `ToolTrustConfig.lastSeenPath` is a string and
  `recordPath` is returned as given (not normalised).
- `ToolContextState` keys are plain object keys, so integer-like variable names sort first.
- Function tools declare their schema with zod (v3) or JSON Schema:
  `functionTool(fn, {name, description, schema})`, and `fn` receives the arguments object. A tool
  without a schema gets an open `{"type": "object"}` and a warning. A zod v4 schema throws a
  `TypeError` (import from `zod/v3` or pass a JSON Schema). The dict tool format uses the key
  `inputSchema`; `ValueError` is an `Error` with `name = "ValueError"`.
- `MCPServer` supports `await using` for cleanup but does not connect on entry: call
  `await server.connect()` first.
- Catalogue review: a non-string description is rendered as its repr text, and integer-like tool,
  server or schema keys iterate first (JS object order) in `formatSchemaDescriptions` and
  `findIdenticalCatalog`.
- Pin files have a stable byte layout, and `loadPins` keeps their numbers exact. `reviewServer`
  prints through an `out` option (default `console.log`).

Docs: [tools.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/tools.md). Licensed under the Apache License, Version 2.0.
