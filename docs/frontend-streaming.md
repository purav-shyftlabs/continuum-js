# Frontend streaming

TS-only. Stream an agent run from a server route to a browser over Server-Sent Events, read it back
as agent events, and show it in React. No new event types or payloads: every SSE message holds one
`AgentEvent.toDict()`, the same wire form Python emits (see [agent.md §3](agent.md#runstream)).

| Piece | Import | Runs on |
|---|---|---|
| `toResponse`, `toReadableStream`, `SSE_HEADERS` | `shyftlabs-continuum-ts/agent` | Node 22+, Next.js route handlers, Bun, Deno, edge |
| `pipeToNodeResponse` | `shyftlabs-continuum-ts/agent` | Express, NestJS (`@Res()`), Fastify (`reply.raw`), plain `node:http` |
| `readAgentStream`, `AgentStreamError`, `partialObjects`, `parsePartialJson` | `shyftlabs-continuum-ts/react/client` | any runtime with web streams; no React needed |
| `useAgent`, `agentReducer` (+ everything in `/react/client`) | `shyftlabs-continuum-ts/react` | React 18+ client components |

`react` is an optional peer dependency (`>=18`): install it only if you use `useAgent`. The hook
needs no framework: it works in any React 18+ app (Vite, Create React App, Remix, Next.js). The
agent itself runs on your server, never in the browser (it holds your API keys).

## Server: `toResponse`

```ts
import { AgentRunner, BaseAgent, toResponse } from "shyftlabs-continuum-ts/agent";

const runner = new AgentRunner();
const agent = new BaseAgent({ name: "support", instructions: "Help the user." });

// A Next.js App Router route handler (app/api/chat/route.ts); the same code works in Bun.serve,
// Deno.serve or any fetch-style handler.
export async function POST(request: Request): Promise<Response> {
  const { input, sessionId } = (await request.json()) as { input: string; sessionId?: string };
  return toResponse(runner.runStream(agent, input, { sessionId }), { signal: request.signal });
}
```

- **Body**: one `data: <json>\n\n` message per event, pulled from the run one at a time as the client
  reads (back-pressure: a slow client slows the run, nothing is buffered ahead).
- **Headers**: `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache,
  no-transform`, `x-accel-buffering: no` (`SSE_HEADERS`). `headers` and `status` options add to them.
- **Abort**: a client disconnect cancels the body, and an aborted `signal` (pass `request.signal`)
  closes it. Either one stops iterating `runStream`, which stops the run without finalizing it,
  exactly like breaking out of a `for await` loop.
- **Errors**: a runner error arrives as its normal `run_error` and `run_end` events, then the body
  ends. An error with no `run_error` event (a workflow agent's failure, an event that is not
  JSON-serializable) is sent as one `event: error` message `{ error, error_type }`.

`toReadableStream(events, { signal })` gives the `ReadableStream<Uint8Array>` alone, for frameworks
that build their own response.

## Server: Express and `node:http`

A Node `http.ServerResponse` does not take a web `Response`; `pipeToNodeResponse` writes the same
SSE body into it, with back-pressure, and a client disconnect stops the run:

```ts nocheck
import express from "express";
import { AgentRunner, BaseAgent, pipeToNodeResponse } from "shyftlabs-continuum-ts/agent";

const runner = new AgentRunner();
const agent = new BaseAgent({ name: "support", instructions: "Help the user." });
const app = express();
app.post("/api/chat", express.json({ limit: "10mb" }), async (req, res) => {
  await pipeToNodeResponse(res, runner.runStream(agent, req.body.input));
});
app.listen(8080);
```

It takes the same `status`, `headers`, `signal` and `onPause` options as `toResponse`. In NestJS, inject the raw response with `@Res()` and
call `await pipeToNodeResponse(res, runner.runStream(agent, body.input))` in the handler. Bun
(`Bun.serve`) and Deno (`Deno.serve`) take `toResponse` directly; with Bun, set `idleTimeout: 0`
(or a value above your longest silence between events): its default closes a connection idle for
10 seconds.

## Client without React: `readAgentStream`

```ts
import { AgentStreamError, readAgentStream } from "shyftlabs-continuum-ts/react/client";

const response = await fetch("/api/chat", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ input: "Where is my order?" }),
});
try {
  for await (const event of readAgentStream(response)) {
    if (event.type === "content_delta") console.log(String(event.data.content));
    if (event.type === "run_error") console.error(event.data.error);
  }
} catch (e) {
  if (e instanceof AgentStreamError) console.error(e.errorType, e.message); // non-2xx or `event: error`
  else throw e;
}
```

It takes a `Response` or a `ReadableStream`, yields `AgentEventDict`s (snake_case wire keys), and
throws `AgentStreamError` for a non-2xx response (`errorType` `"HTTPError"`, message `HTTP <status>:
<first 1000 chars of the body>`), a 2xx response whose `content-type` is set but is not
`text/event-stream` (`"ContentTypeError"`), a message whose data is not an agent event
(`"ParseError"`), or a server `event: error` message (the server's error class name). A network
error is rethrown as it is. Breaking out of the loop cancels the body, which aborts the request.

The parser follows the SSE format: LF, CRLF and CR line endings, a leading BOM, comment and
keep-alive lines (`: ...`), `id:`/`retry:` and unknown fields (ignored), data split over several
`data:` lines, and chunks cut anywhere (mid-line, mid-UTF-8 character). Messages with empty data or
a named event other than `message` and `error` are skipped.

## React: `useAgent`

```tsx
"use client";
import { useAgent } from "shyftlabs-continuum-ts/react";

export function Chat() {
  const { messages, status, error, send, stop } = useAgent({
    api: "/api/chat",
    body: { sessionId: "s-123" }, // sent with every request next to `input`
  });
  return (
    <div>
      {messages.map((m, i) => <p key={i}><b>{m.role}:</b> {m.content}</p>)}
      {error && <p role="alert">{error.message}</p>}
      <button onClick={() => send("Where is my order?")} disabled={status === "streaming"}>Ask</button>
      <button onClick={stop} disabled={status !== "streaming"}>Stop</button>
    </div>
  );
}
```

`send(input)` POSTs `{ ...body, input }` as JSON and streams the reply. `input` is text or a list
of parts, sent as they are to `runner.runStream(agent, input)` on the server:

```ts nocheck
send([
  { type: "text", text: "What is on this receipt?" },
  { type: "image", data: base64Png, media_type: "image/png" }, // or { type: "image", url }
  { type: "file", data: base64Pdf, media_type: "application/pdf", filename: "invoice.pdf" },
]);
```

The user turn in `messages` then shows the text parts and keeps the list in `parts`. Raise your
server's JSON body limit for images (Express's default is 100 KB). The hook returns:

| Field | Meaning |
|---|---|
| `messages` | Every `{ role, content }` turn; the last is the assistant reply being streamed |
| `content` | The current reply's text: CONTENT_DELTAs appended, replaced by CONTENT_COMPLETE / a non-empty RUN_END `content` |
| `events` | Every event of the current run, in order (tool calls, handoffs, ...) |
| `status` | `"idle"`, `"streaming"`, `"paused"` (waiting for approval), `"done"` or `"error"` |
| `error` | The RUN_ERROR message, an `AgentStreamError`, or a network error |
| `interruptions`, `pausedRunId` | The calls a paused run waits on, and its run id |
| `send(input)`, `stop()` | Start a run (aborting one in progress) / abort the current run |
| `resume(decisions)` | Answer a paused run and stream the rest of the reply |

Unmounting aborts the request. The `/react` entry starts with `"use client"`, so a Next.js App
Router server module can import it; `/react/client` has no directive and no React, for server code
(route handlers) as well as the browser. The state logic is the pure `agentReducer(state, action)` with
`initialAgentState`, exported for your own store (Redux, Zustand) or tests.

## Approvals: pause and resume

With `AgentConfig({ interruptOnDefer: true })` and an approval handler that defers (see
[tools.md](tools.md#pause-and-resume-without-temporal-ts-only)), a streamed run stops at a tool
call that needs a person's approval. RUN_END then carries `interruptions` and `run_state`. The
state must stay on your server: it holds the whole transcript, and a client could forge it. So
`toResponse` and `pipeToNodeResponse` remove `run_state` from the wire and pass it to `onPause`:

```ts
import {
  AgentConfig,
  AgentRunner,
  BaseAgent,
  type ResumeDecisions,
  ToolApprovalDecision,
  toResponse,
} from "shyftlabs-continuum-ts/agent";

const runner = new AgentRunner();
const agent = new BaseAgent({
  name: "payments",
  instructions: "Help with payments.",
  config: new AgentConfig({
    toolApproval: new Set(["*transfer_funds"]),
    approvalHandler: async () => new ToolApprovalDecision({ approved: false, deferred: true }),
    interruptOnDefer: true,
  }),
});
const paused = new Map<string, Record<string, unknown>>(); // use Redis or a database in production

export async function POST(request: Request): Promise<Response> {
  const { input, runId, decisions } = (await request.json()) as {
    input?: string;
    runId?: string;
    decisions?: ResumeDecisions;
  };
  const state = runId ? paused.get(runId) : undefined;
  if (runId && !state) return new Response("no such paused run", { status: 404 });
  if (runId) paused.delete(runId);
  const events = state
    ? runner.resumeStream(agent, state, decisions)
    : runner.runStream(agent, input ?? "");
  return toResponse(events, {
    signal: request.signal,
    onPause: (s) => void paused.set(String(s.run_id), s),
  });
}
```

In the browser, `status` becomes `"paused"` and `interruptions` lists the calls. `resume(decisions)`
POSTs `{ ...body, runId, decisions }` (to `resumeApi`, or `api` by default) and streams the rest of
the reply into the same assistant turn:

```tsx
const { status, interruptions, resume } = useAgent({ api: "/api/chat" });
if (status === "paused") {
  return interruptions.map((call) => (
    <div key={call.id}>
      {call.tool_name} {JSON.stringify(call.arguments)}
      <button onClick={() => resume({ [call.id]: { approved: true } })}>Approve</button>
      <button onClick={() => resume({ [call.id]: { approved: false, reason: "No" } })}>Reject</button>
    </div>
  ));
}
```

A pending call with no `approved: true` decision is denied. A state resumes once: delete it when you
resume it, as above.

## Streamed structured output: `partialObjects`

For an agent with an `outputSchema`, `partialObjects(events, schema)` folds the CONTENT_DELTA text
through a tolerant partial-JSON parser and yields each new partial object, then one final object
validated with the zod schema. It works on `runner.runStream(...)` on the server and on
`readAgentStream(...)` in the browser.

```ts
import { defineOutputSchema } from "shyftlabs-continuum-ts/llm";
import { partialObjects, readAgentStream } from "shyftlabs-continuum-ts/react/client";
import { z } from "zod";

const Plan = defineOutputSchema("Plan", z.object({ intent: z.string(), steps: z.array(z.string()) }));
const response = await fetch("/api/plan", { method: "POST", body: JSON.stringify({ input: "..." }) });

for await (const update of partialObjects(readAgentStream(response), Plan)) {
  if (update.done) console.log("final", update.object.steps); // typed and validated
  else console.log("so far", update.object.intent ?? "", update.object.steps?.length ?? 0);
}
```

- Partial updates are `DeepPartial<T>`: open strings appear as written so far; a member whose value
  is an unfinished number or literal is left out until it completes.
- The final object is RUN_END's `structured_output` when the runner set it, else the first
  complete JSON object in the streamed text (text after it is ignored). It is checked with `schema`
  (a zod schema or a `defineOutputSchema` result); a failed check throws the schema's error.
- Other errors, once the run ended: RUN_END's `structured_output_error` (the runner gave up on the
  output) throws `Error("Structured output unavailable: ...")`, and text with no complete JSON
  object throws a `SyntaxError`. A stream that ends without RUN_END (stopped, aborted) or after a
  `run_error` gets no final update and no error.
- `parsePartialJson(text)` is the parser alone: it never throws, returns `undefined` when nothing
  usable has arrived, and equals `JSON.parse(text)` for a complete document. Keys such as
  `__proto__` become own properties, as with `JSON.parse`; nesting deeper than 512 levels is cut
  off there, so hostile input cannot overflow the stack.

## Limitations

- The output must be a JSON object; text before the first `{` (a preamble, a code fence) is skipped.
  The text resets at each tool call, so only the last turn's text counts.
- `partialObjects` re-parses the whole text at each delta: fine for outputs of tens of KB.
- `useAgent` keeps the chat in memory; reload the history from your session store yourself.
- Next.js: do not list `shyftlabs-continuum-ts` in `serverExternalPackages` when a page uses
  `useAgent`. An external package loads its own React while Next renders with its own copy, so the
  hook fails to pre-render (`Cannot read properties of null (reading 'useReducer')`). Since 0.1.1 the
  package works bundled (webpack and Turbopack), so the setting is not needed.
- Workflow agents have no token stream: they arrive as one CONTENT_DELTA (see
  [agent.md](agent.md#runstream)).
