// TS-only: readAgentStream SSE framing and failure paths on generated streams: any line ending (LF,
// CRLF, CR) cut at any byte, BOM, comments and id/retry/unknown fields, multi-line data, empty data,
// named events, malformed data, server error messages, HTTP and content-type errors, a null body,
// network errors mid-stream, early break, reader lock release and concurrent streams.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentStreamError, readAgentStream } from "../../src/read-stream.js";

const enc = new TextEncoder();

/** A stream of the given byte chunks; records whether it was cancelled. */
function streamOf(chunks: Uint8Array[], opts: { error?: unknown } = {}) {
  const state = { cancelled: false };
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    // One chunk per pull, so an error comes after the chunks before it were read.
    pull(controller) {
      const c = chunks[i++];
      if (c) controller.enqueue(c);
      else if (opts.error !== undefined) controller.error(opts.error);
      else controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

/** `bytes` cut at the given offsets. */
function cut(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b);
  const out: Uint8Array[] = [];
  let at = 0;
  for (const p of [...points, bytes.length]) {
    out.push(bytes.slice(at, p));
    at = p;
  }
  return out;
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

async function failure(it: AsyncIterable<unknown>): Promise<unknown> {
  try {
    await collect(it);
  } catch (e) {
    return e;
  }
  throw new Error("expected the stream to throw");
}

const sse = (text: string) => readAgentStream(streamOf([enc.encode(text)]).stream);
const agentEvent = fc.record({
  type: fc.string({ unit: "binary" }),
  data: fc.dictionary(fc.string({ unit: "binary" }), fc.jsonValue()),
  run_id: fc.string(),
});
const eol = fc.constantFrom("\n", "\r\n", "\r");
/** Lines a server or proxy may add that carry no event data. */
const noise = fc.constantFrom(": keep-alive", ":", "id: 42", "retry: 3000", "foo: bar", "id");

describe("readAgentStream framing (TS-only)", () => {
  it("decodes any line endings, noise lines, multi-line data, BOM and chunking", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(agentEvent, fc.array(noise, { maxLength: 2 }), fc.boolean()), {
          maxLength: 5,
        }),
        eol,
        fc.boolean(),
        fc.array(fc.nat(), { maxLength: 15 }),
        async (items, end, bom, cuts) => {
          let text = bom ? "﻿" : "";
          for (const [event, extra, pretty] of items) {
            // Pretty JSON spread over several data: lines is joined back with "\n".
            const json = JSON.stringify(event, null, pretty ? 2 : undefined);
            const lines = [
              ...extra,
              ...json.split("\n").map((l, i) => (i % 2 ? `data:${l}` : `data: ${l}`)),
            ];
            text += `${lines.join(end)}${end}${end}`;
          }
          const got = await collect(readAgentStream(streamOf(cut(enc.encode(text), cuts)).stream));
          expect(got).toEqual(items.map(([e]) => JSON.parse(JSON.stringify(e))));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a CR-only event at the very end of the stream is delivered", async () => {
    const bytes = enc.encode('data: {"type":"a","data":{}}\r\r');
    for (let i = 0; i <= bytes.length; i++) {
      const got = await collect(readAgentStream(streamOf(cut(bytes, [i])).stream));
      expect(got).toEqual([{ type: "a", data: {} }]);
    }
  });

  it("a CR then a chunk holding only part of a UTF-8 character keeps the CR-LF pairing", async () => {
    // "\r" | first byte of "é" | rest of "é": the empty decode must not end the CR-LF wait.
    const e = enc.encode("é");
    const chunks = [
      enc.encode('data: {"type":"a","data":{}}\r'),
      enc.encode("\n\r\n"),
      enc.encode('data: {"type":"'),
      e.slice(0, 1),
      e.slice(1),
      enc.encode('","data":{}}\r'),
      e.slice(0, 0),
      enc.encode("\n\r\n"),
    ];
    expect(await collect(readAgentStream(streamOf(chunks).stream))).toEqual([
      { type: "a", data: {} },
      { type: "é", data: {} },
    ]);
  });

  it("empty data, events without data and unnamed-only events dispatch nothing", async () => {
    const ok = '{"type":"ok","data":{}}';
    const text = `data:\n\ndata: \n\nevent: ping\n\nevent: ping\ndata: ${ok}\n\nevent: message\ndata: ${ok}\n\n`;
    expect(await collect(sse(text))).toEqual([{ type: "ok", data: {} }]);
  });

  it("an event without its closing blank line is discarded", async () => {
    await fc.assert(
      fc.asyncProperty(agentEvent, async (e) => {
        expect(await collect(sse(`data: ${JSON.stringify(e)}\n`))).toEqual([]);
      }),
      { numRuns: 20 },
    );
  });

  it("a multi-megabyte event in small chunks decodes in linear time", async () => {
    const content = "x".repeat(4_000_000);
    const bytes = enc.encode(`data: ${JSON.stringify({ type: "big", data: { content } })}\n\n`);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 1024) chunks.push(bytes.slice(i, i + 1024));
    const t = performance.now();
    const [got] = await collect(readAgentStream(streamOf(chunks).stream));
    expect(String(got?.data.content)).toHaveLength(content.length);
    expect(performance.now() - t).toBeLessThan(5_000);
  });

  it("two streams read in alternation do not share parser state", async () => {
    const make = (tag: string) =>
      readAgentStream(
        streamOf([0, 1, 2].map((i) => enc.encode(`data: {"type":"${tag}${i}","data":{}}\r\n\r\n`)))
          .stream,
      );
    const a = make("a");
    const b = make("b");
    const got: string[] = [];
    for (let i = 0; i < 3; i++) {
      got.push(((await a.next()).value as { type: string }).type);
      got.push(((await b.next()).value as { type: string }).type);
    }
    expect(got).toEqual(["a0", "b0", "a1", "b1", "a2", "b2"]);
  });

  it("a stream from another realm (only getReader) is read too", async () => {
    const { stream } = streamOf([enc.encode('data: {"type":"x","data":{}}\n\n')]);
    const foreign = {
      getReader: () => stream.getReader(),
    } as unknown as ReadableStream<Uint8Array>;
    expect(await collect(readAgentStream(foreign))).toEqual([{ type: "x", data: {} }]);
  });
});

describe("readAgentStream errors (TS-only)", () => {
  it("data that is not an agent event object throws ParseError", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .oneof(
            fc.constantFrom(
              "[DONE]",
              "{",
              "null",
              "[1]",
              '"s"',
              "1",
              '{"data":{}}',
              '{"type":1,"data":{}}',
              '{"type":"a"}',
              '{"type":"a","data":null}',
              '{"type":"a","data":"s"}',
            ),
            fc.string().filter((s) => !s.includes("\n") && !s.includes("\r")),
          )
          .filter((s) => s.trim() !== "" && !/^\s*\{"type":"[^"]*","data":\{/.test(s)),
        async (data) => {
          const err = await failure(sse(`data: ${data}\n\n`));
          expect(err).toBeInstanceOf(AgentStreamError);
          expect((err as AgentStreamError).errorType).toBe("ParseError");
        },
      ),
      { numRuns: 60 },
    );
  });

  it("an `event: error` message throws its error and error_type, whatever its data", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.string(), async (message, type) => {
        const err = await failure(
          sse(
            `data: {"type":"a","data":{}}\n\nevent: error\ndata: ${JSON.stringify({ error: message, error_type: type })}\n\n`,
          ),
        );
        expect(err).toMatchObject({ name: "AgentStreamError", message, errorType: type });
      }),
      { numRuns: 30 },
    );
    for (const [data, message] of [
      ["not json", "not json"],
      ["{}", ""],
      ["[1]", "[1]"],
    ] as const) {
      expect(await failure(sse(`event: error\ndata: ${data}\n\n`))).toMatchObject({
        message,
        errorType: "Error",
      });
    }
    expect(await failure(sse("event: error\n\n"))).toMatchObject({
      message: "",
      errorType: "Error",
    });
  });

  it("a non-2xx response throws HTTPError with the status and at most 1000 chars of body", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 400, max: 599 }),
        fc.string({ maxLength: 2000 }),
        async (status, body) => {
          const err = await failure(readAgentStream(new Response(body, { status })));
          expect(err).toMatchObject({
            errorType: "HTTPError",
            message: `HTTP ${status}: ${body.slice(0, 1000)}`.trim(),
          });
        },
      ),
      { numRuns: 30 },
    );
  });

  it("a non-2xx response whose body cannot be read still throws HTTPError", async () => {
    const res = {
      ok: false,
      status: 502,
      headers: new Headers(),
      text: () => Promise.reject(new TypeError("body used")),
    } as unknown as Response;
    expect(await failure(readAgentStream(res))).toMatchObject({
      errorType: "HTTPError",
      message: "HTTP 502:",
    });
  });

  it("a 2xx response that is not text/event-stream throws ContentTypeError", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "application/json",
          "text/html; charset=utf-8",
          "text/plain",
          "text/event-streamx",
        ),
        fc.json(),
        async (type, body) => {
          const err = await failure(
            readAgentStream(new Response(body, { headers: { "content-type": type } })),
          );
          expect(err).toMatchObject({
            errorType: "ContentTypeError",
            message: `Expected text/event-stream, got ${type}: ${body}`.trim(),
          });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("text/event-stream in any case or with parameters, or no content-type, is read", async () => {
    const line = 'data: {"type":"x","data":{}}\n\n';
    for (const type of ["text/event-stream", "TEXT/EVENT-STREAM; charset=utf-8", null]) {
      const res = new Response(enc.encode(line), type ? { headers: { "content-type": type } } : {});
      if (!type) expect(res.headers.get("content-type")).toBeNull();
      expect(await collect(readAgentStream(res))).toEqual([{ type: "x", data: {} }]);
    }
  });

  it("a 2xx response with no body yields nothing", async () => {
    for (const status of [200, 204]) {
      expect(await collect(readAgentStream(new Response(null, { status })))).toEqual([]);
    }
  });

  it("a network error mid-stream propagates after the events before it; the lock is released", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(agentEvent, { maxLength: 3 }), async (events) => {
        const failure_ = new TypeError("network error");
        const { stream } = streamOf(
          events.map((e) => enc.encode(`data: ${JSON.stringify(e)}\n\n`)),
          { error: failure_ },
        );
        const got: unknown[] = [];
        await expect(
          (async () => {
            for await (const e of readAgentStream(stream)) got.push(e);
          })(),
        ).rejects.toBe(failure_);
        expect(got).toEqual(events.map((e) => JSON.parse(JSON.stringify(e))));
        expect(stream.locked).toBe(false);
      }),
      { numRuns: 20 },
    );
  });

  it("breaking out early or a thrown parse error cancels the body and releases the lock", async () => {
    const ok = enc.encode('data: {"type":"x","data":{}}\n\n');
    const a = streamOf([ok, ok, ok]);
    for await (const _ of readAgentStream(a.stream)) break;
    expect([a.state.cancelled, a.stream.locked]).toEqual([true, false]);
    const b = streamOf([ok, enc.encode("data: nope\n\n"), ok]);
    expect(await failure(readAgentStream(b.stream))).toBeInstanceOf(AgentStreamError);
    expect([b.state.cancelled, b.stream.locked]).toEqual([true, false]);
    const c = streamOf([ok]);
    await collect(readAgentStream(c.stream));
    expect([c.state.cancelled, c.stream.locked]).toEqual([false, false]);
  });
});
