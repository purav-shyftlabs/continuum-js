// Same fix as @continuum/llm-openai openai-common.ts (the SDKs share the Stainless SSE parser and its bug).
import type Anthropic from "@anthropic-ai/sdk";

/** A `fetch` as the SDK calls it. */
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const LF = 10;
const CR = 13;
const EXTRA_LF = new Uint8Array([LF]);

/**
 * Re-yield an SSE body, adding one `\n` whenever the bytes so far end in a blank line. The SDK's
 * `iterSSEChunks` (0.36) scans for `\n\n` with `i < buffer.length - 2`, so an event whose `\n\n` ends the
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

/**
 * Install {@link flushSseEvents} on an SDK client: wraps its fetch (the SDK default or a
 * caller's fetch) and swaps the body of event-stream responses.
 */
export function flushSseOn(client: Anthropic): void {
  const c = client as unknown as { fetch: FetchLike };
  const inner = c.fetch;
  c.fetch = async (input, init) => {
    const res = await inner(input, init);
    const body = res.body as unknown;
    const sse = res.headers.get("content-type")?.includes("text/event-stream");
    // shortcut: a body without async iteration (none on Node 22+, Bun, Deno) keeps the SDK's delay.
    if (sse && body && Symbol.asyncIterator in (body as object)) {
      Object.defineProperty(res, "body", { value: flushSseEvents(body as AsyncIterable<unknown>) });
    }
    return res;
  };
}
