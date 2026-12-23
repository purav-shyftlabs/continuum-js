// TS-only: serve `runner.runStream(...)` to a browser as Server-Sent Events. One `data:` message per
// event, holding `event.toDict()` (the wire form Python emits); web streams only, so it runs on
// Node 22+, Next.js route handlers, Bun, Deno and edge runtimes. `readAgentStream` in
// `@shyftlabs/continuum-react/client` reads it back.

/** What the SSE helpers need from an event: `AgentEvent` has both. */
export interface SerializableEvent {
  type: string;
  toDict(): Record<string, unknown>;
}

/** Options of {@link toReadableStream}. */
export interface AgentStreamOptions {
  /** Stops the run when aborted, e.g. `request.signal` in a route handler. */
  signal?: AbortSignal;
  /**
   * Called with the paused run's state when the run pauses for approval (`interruptOnDefer`): store
   * it on the server and resume it with `runner.resumeStream`. The state never goes to the client.
   */
  onPause?: (runState: Record<string, unknown>) => void | Promise<void>;
}

/** Options of {@link toResponse}. */
export interface AgentResponseOptions extends AgentStreamOptions {
  /** HTTP status, 200 by default. */
  status?: number;
  /** Extra headers, merged over the SSE ones. */
  headers?: Record<string, string>;
}

/** The headers {@link toResponse} sets. */
export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  // Turns off proxy buffering (nginx), so each event reaches the client when it is sent.
  "x-accel-buffering": "no",
});

function errorPayload(e: unknown): string {
  let error: string;
  let errorType: string;
  try {
    error = e instanceof Error ? String(e.message) : String(e);
    errorType = e instanceof Error ? String(e.name) : typeof e;
  } catch {
    // A thrown value that cannot be turned into a string (`Object.create(null)`, a throwing getter).
    error = "unknown error";
    errorType = typeof e;
  }
  return JSON.stringify({ error, error_type: errorType });
}

/**
 * Encode an agent event stream as SSE bytes. Events are pulled one at a time, as the client reads.
 * A cancelled body (client disconnect) or an aborted `signal` stops iterating, which stops the
 * run. When the stream throws, the runner has already sent RUN_ERROR and RUN_END and the body just
 * ends; an error that came with no RUN_ERROR event (a workflow agent's failure, an event that is
 * not JSON-serializable) is sent as an `event: error` message `{ error, error_type }` first.
 */
export function toReadableStream(
  events: AsyncIterable<SerializableEvent>,
  options: AgentStreamOptions = {},
): ReadableStream<Uint8Array> {
  const it = events[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const { signal } = options;
  let sawRunError = false;
  let closed = false;
  let ctrl: ReadableStreamDefaultController<Uint8Array>;
  // stop() removes this listener, so it only fires while the stream is open.
  const onAbort = (): void => {
    void stop(true);
    ctrl.close();
  };
  /** Stop for good; `it.return()` runs only while the iterator is suspended (cancel, abort, bad event). */
  const stop = async (returnIt: boolean): Promise<void> => {
    if (closed) return; // a cancel after close() while chunks are still queued
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    if (!returnIt) return;
    try {
      await it.return?.();
    } catch {
      // The run is being abandoned: an error from its cleanup has nowhere to go.
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
      if (!signal) return;
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      let r: IteratorResult<SerializableEvent>;
      try {
        r = await it.next();
      } catch (e) {
        // A throwing iterator is finished: no `return()`, as in `for await`.
        if (closed) return;
        await stop(false);
        if (!sawRunError)
          controller.enqueue(encoder.encode(`event: error\ndata: ${errorPayload(e)}\n\n`));
        controller.close();
        return;
      }
      if (closed) return;
      if (r.done) {
        await stop(false);
        controller.close();
        return;
      }
      try {
        const dict = r.value.toDict();
        const data = dict.data as Record<string, unknown> | undefined;
        if (r.value.type === "run_end" && data && Object.hasOwn(data, "run_state")) {
          // The paused state is server-only: a client could forge the transcript it carries.
          const { run_state: runState, ...rest } = data;
          dict.data = rest;
          await options.onPause?.(runState as Record<string, unknown>);
        }
        const line = `data: ${JSON.stringify(dict)}\n\n`;
        if (r.value.type === "run_error") sawRunError = true;
        controller.enqueue(encoder.encode(line));
      } catch (e) {
        // The event cannot be sent (not JSON-serializable): stop the still-suspended run.
        await stop(true);
        controller.enqueue(encoder.encode(`event: error\ndata: ${errorPayload(e)}\n\n`));
        controller.close();
      }
    },
    cancel: () => stop(true),
  });
}

/**
 * A web-standard `Response` that streams the events as Server-Sent Events: return it from a
 * Next.js route handler, a Bun or Deno server, or any fetch-style handler. See
 * {@link toReadableStream} for abort and error handling.
 */
export function toResponse(
  events: AsyncIterable<SerializableEvent>,
  options: AgentResponseOptions = {},
): Response {
  // A Headers object, so an override in another case ("Content-Type") replaces the default.
  const headers = new Headers(SSE_HEADERS);
  for (const [k, v] of Object.entries(options.headers ?? {})) headers.set(k, v);
  return new Response(toReadableStream(events, options), {
    status: options.status ?? 200,
    headers,
  });
}

/** The part of a Node `http.ServerResponse` (Express `res`) that {@link pipeToNodeResponse} uses. */
export interface NodeResponseLike {
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: Uint8Array): boolean;
  end(): unknown;
  once(event: "drain" | "close", listener: () => void): unknown;
}

/**
 * Stream the events as Server-Sent Events into a Node `http.ServerResponse` (Express, Fastify's
 * `reply.raw`, plain `node:http`). A client disconnect stops the run. Resolves when the body ended
 * or, after a disconnect, once the run has stopped.
 */
export async function pipeToNodeResponse(
  res: NodeResponseLike,
  events: AsyncIterable<SerializableEvent>,
  options: AgentResponseOptions = {},
): Promise<void> {
  const reader = toReadableStream(events, options).getReader();
  let gone: Promise<void> | null = null;
  res.once("close", () => {
    gone = reader.cancel();
  });
  res.writeHead(options.status ?? 200, { ...SSE_HEADERS, ...options.headers });
  for (;;) {
    const { done, value } = await reader.read();
    if (done || gone) break;
    // Back-pressure: wait for the socket to drain (or close) before pulling the next event.
    if (!res.write(value)) {
      await new Promise<void>((resolve) => {
        res.once("drain", resolve);
        res.once("close", resolve);
      });
    }
  }
  if (gone) await gone;
  else res.end();
}
