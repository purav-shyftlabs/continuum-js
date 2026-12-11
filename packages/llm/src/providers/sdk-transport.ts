// TS-only transport fixes for the Stainless-generated SDKs (openai@4, @anthropic-ai/sdk@0.36), which
// share the same core: `fetchWithTimeout`, the SSE parser and pretty-printed JSON bodies. Python's SDKs
// (httpx) send compact JSON, read each body chunk under the request timeout and turn a failed body
// read into APIConnectionError / APITimeoutError; this module gives the TS SDKs the same behaviour.

/** Builds the SDK's own connection errors, so the provider's error mapping classifies them. */
export interface SdkTransportErrors {
  /** The SDK's `APIConnectionError` ("Connection error.") for a body read that failed. */
  connection: (cause: unknown) => Error;
  /** The SDK's `APIConnectionTimeoutError` ("Request timed out.") for a body read that timed out. */
  timeout: () => Error;
}

type FetchWithTimeout = (
  url: string,
  init: { body?: unknown; headers?: Record<string, string> } | undefined,
  ms: number,
  controller: AbortController,
) => Promise<Response>;

const LF = 10;
const CR = 13;
const EXTRA_LF = new Uint8Array([LF]);

/**
 * Re-yield an SSE body, adding one `\n` whenever the bytes so far end in a blank line. The SDKs'
 * `iterSSEChunks` scans for `\n\n` with `i < buffer.length - 2`, so an event whose `\n\n` ends the
 * buffer is only split off when the next bytes arrive: every streamed token reached us one network
 * chunk late. The extra `\n` is one more blank line, which SSE ignores (no data to dispatch).
 */
export async function* flushSseEvents(body: AsyncIterable<unknown>): AsyncGenerator<unknown> {
  let prev = -1;
  let last = -1;
  for await (const chunk of body) {
    yield chunk;
    const bytes =
      typeof chunk === "string"
        ? new TextEncoder().encode(chunk)
        : chunk instanceof ArrayBuffer
          ? new Uint8Array(chunk)
          : (chunk as Uint8Array);
    if (!bytes?.length) continue;
    prev = bytes.length > 1 ? (bytes[bytes.length - 2] as number) : last;
    last = bytes[bytes.length - 1] as number;
    if (prev === last && (last === LF || last === CR)) yield EXTRA_LF;
  }
}

const IDLE = Symbol("idle");

/**
 * Re-yield a response body, failing like httpx when a read fails: no chunk within `ms` (httpx's per-read
 * timeout) aborts the request and throws `errors.timeout()`; any other read error except an abort
 * throws `errors.connection(cause)`.
 */
export async function* guardBodyReads(
  body: AsyncIterable<unknown>,
  ms: number,
  abort: () => void,
  errors: SdkTransportErrors,
): AsyncGenerator<unknown> {
  const it = body[Symbol.asyncIterator]();
  let finished = false;
  try {
    yield* readAll();
  } finally {
    // The consumer stopped early: release the body (cancels the reader / destroys the stream).
    if (!finished) it.return?.()?.catch(() => {});
  }

  async function* readAll(): AsyncGenerator<unknown> {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<typeof IDLE>((resolve) => {
        timer = setTimeout(() => resolve(IDLE), ms);
      });
      let step: IteratorResult<unknown> | typeof IDLE;
      try {
        step = await Promise.race([it.next(), idle]);
      } catch (e) {
        // A caller's abort: the SDK stream ends quietly on it, as before.
        finished = true;
        if ((e as { name?: unknown } | null)?.name === "AbortError") throw e;
        throw errors.connection(e);
      } finally {
        clearTimeout(timer);
      }
      if (step === IDLE) {
        finished = true;
        abort();
        throw errors.timeout();
      }
      if (step.done) {
        finished = true;
        return;
      }
      yield step.value;
    }
  }
}

/** A JSON request body re-serialised compactly (the SDKs indent by 2; Python sends `(",", ":")`). */
function compactJson(init: Parameters<FetchWithTimeout>[1]): Parameters<FetchWithTimeout>[1] {
  const headers = init?.headers;
  if (!headers || typeof init.body !== "string") return init;
  const type = Object.keys(headers).find((k) => k.toLowerCase() === "content-type");
  if (!type || !headers[type]?.includes("application/json")) return init;
  let body: string;
  try {
    body = JSON.stringify(JSON.parse(init.body));
  } catch {
    return init;
  }
  const next = { ...headers };
  for (const k of Object.keys(next)) {
    if (k.toLowerCase() === "content-length") {
      next[k] = String(new TextEncoder().encode(body).length);
    }
  }
  return { ...init, body, headers: next };
}

/**
 * Install the transport fixes on a Stainless SDK client (openai@4, @anthropic-ai/sdk): compact JSON
 * request bodies, and for event-stream responses {@link flushSseEvents} plus
 * {@link guardBodyReads} with the request's own timeout. The body object itself is kept (only its
 * async iterator is replaced) because node-fetch destroys it on a dropped connection.
 */
export function patchSdkTransport(client: object, errors: SdkTransportErrors): void {
  const c = client as { fetchWithTimeout: FetchWithTimeout };
  const inner = c.fetchWithTimeout.bind(client);
  c.fetchWithTimeout = async (url, init, ms, controller) => {
    const res = await inner(url, compactJson(init), ms, controller);
    const body = res.body as unknown as Record<symbol, unknown> | null;
    const sse = res.headers.get("content-type")?.includes("text/event-stream");
    // shortcut: a body without async iteration (none on Node 22+, Bun, Deno) keeps the SDK's behaviour.
    if (sse && body && typeof body[Symbol.asyncIterator] === "function") {
      const iterate = (body[Symbol.asyncIterator] as () => AsyncIterator<unknown>).bind(body);
      const source = { [Symbol.asyncIterator]: iterate };
      Object.defineProperty(body, Symbol.asyncIterator, {
        configurable: true,
        value: () =>
          flushSseEvents(guardBodyReads(source, ms, () => controller.abort(), errors))[
            Symbol.asyncIterator
          ](),
      });
    }
    return res;
  };
}
