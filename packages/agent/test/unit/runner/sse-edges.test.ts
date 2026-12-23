// TS-only: toReadableStream / toResponse edge and error paths on hand-driven iterators: abort before
// start and mid-pull, cancel, iterator.return() called exactly once (never after the iterator
// threw), any thrown value, events that cannot be serialized, header overrides, and payloads with
// line breaks and any Unicode staying one `data:` line. Values are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type SerializableEvent,
  SSE_HEADERS,
  toReadableStream,
  toResponse,
} from "../../../src/index.js";

const ev = (type: string, data: Record<string, unknown> = {}): SerializableEvent => ({
  type,
  toDict: () => ({ type, data }),
});

/** A hand-driven iterator: `next` returns what `step` gives; counts `next` and `return` calls. */
function driven(step: (n: number) => Promise<IteratorResult<SerializableEvent>>) {
  const calls = { next: 0, return: 0 };
  const iterable: AsyncIterable<SerializableEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: () => step(calls.next++),
      return: async () => {
        calls.return++;
        return { done: true, value: undefined };
      },
    }),
  };
  return { iterable, calls };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const text = (s: ReadableStream<Uint8Array>) => new Response(s).text();

/** The `event: error` payload at the end of an SSE body. */
function errorMessage(body: string): { error: unknown; error_type: unknown } {
  const m = /event: error\ndata: (.*)\n\n$/.exec(body);
  expect(m).not.toBeNull();
  return JSON.parse(m?.[1] ?? "") as { error: unknown; error_type: unknown };
}

describe("toReadableStream edges (TS-only)", () => {
  it("a signal aborted before start gives an empty body and never pulls", async () => {
    const { iterable, calls } = driven(async () => ({ done: false, value: ev("x") }));
    const abort = new AbortController();
    abort.abort();
    expect(await text(toReadableStream(iterable, { signal: abort.signal }))).toBe("");
    await tick();
    expect(calls).toEqual({ next: 0, return: 1 });
  });

  it("an abort while a pull is pending closes the body; the late event is dropped", async () => {
    const pending = deferred<IteratorResult<SerializableEvent>>();
    const { iterable, calls } = driven(() => pending.promise);
    const abort = new AbortController();
    const reader = toReadableStream(iterable, { signal: abort.signal }).getReader();
    const read = reader.read();
    await tick(); // the pull is now waiting on next()
    abort.abort();
    expect(await read).toEqual({ done: true, value: undefined });
    pending.resolve({ done: false, value: ev("late") });
    await tick();
    expect(calls).toEqual({ next: 1, return: 1 });
  });

  it("an abort while a pull is pending, then a rejecting next(), sends no error message", async () => {
    const pending = deferred<IteratorResult<SerializableEvent>>();
    const { iterable, calls } = driven(() => pending.promise);
    const abort = new AbortController();
    const body = text(toReadableStream(iterable, { signal: abort.signal }));
    await tick();
    abort.abort();
    pending.reject(new Error("late"));
    expect(await body).toBe("");
    expect(calls.return).toBe(1);
  });

  it("an abort after the stream ended does nothing (the listener is removed)", async () => {
    const { iterable, calls } = driven(async () => ({ done: true, value: undefined }));
    const abort = new AbortController();
    expect(await text(toReadableStream(iterable, { signal: abort.signal }))).toBe("");
    abort.abort();
    await tick();
    expect(calls).toEqual({ next: 1, return: 0 });
  });

  it("cancel calls return() exactly once, also with an abort afterwards", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 4 }), async (reads) => {
        const { iterable, calls } = driven(async () => ({ done: false, value: ev("x") }));
        const abort = new AbortController();
        const reader = toReadableStream(iterable, { signal: abort.signal }).getReader();
        for (let i = 0; i < reads; i++) await reader.read();
        await reader.cancel();
        abort.abort();
        await tick();
        expect(calls.return).toBe(1);
        expect(calls.next).toBeLessThanOrEqual(reads + 1);
      }),
      { numRuns: 20 },
    );
  });

  it("a cancel while next() is pending, then next() rejects: nothing is enqueued", async () => {
    const pending = deferred<IteratorResult<SerializableEvent>>();
    const { iterable, calls } = driven(() => pending.promise);
    const stream = toReadableStream(iterable);
    const reader = stream.getReader();
    await tick(); // start's first pull is now waiting on next()
    await reader.cancel();
    pending.reject(new Error("after cancel"));
    await tick();
    expect(calls).toEqual({ next: 1, return: 1 });
  });

  it("any thrown value becomes one error message; return() is not called on a thrown iterator", async () => {
    await fc.assert(
      fc.asyncProperty(fc.anything({ withNullPrototype: true }), async (thrown) => {
        const { iterable, calls } = driven(async () => {
          throw thrown;
        });
        const err = errorMessage(await text(toReadableStream(iterable)));
        expect(typeof err.error).toBe("string");
        expect(err.error_type).toBe(typeof thrown);
        expect(calls.return).toBe(0);
      }),
      { numRuns: 100 },
    );
  });

  it("an Error keeps its message and class name, a symbol or string its text", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string(),
        fc.stringMatching(/^[A-Za-z]{1,12}$/),
        async (message, name) => {
          const e = new Error(message);
          e.name = name;
          for (const [thrown, error, type] of [
            [e, message, name],
            [message, message, "string"],
            [Symbol(message), `Symbol(${message})`, "symbol"],
          ] as const) {
            const { iterable } = driven(async () => {
              throw thrown;
            });
            expect(errorMessage(await text(toReadableStream(iterable)))).toEqual({
              error,
              error_type: type,
            });
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("an Error whose message getter throws is sent as 'unknown error'", async () => {
    const e = new Error("x");
    Object.defineProperty(e, "message", {
      get() {
        throw new Error("getter");
      },
    });
    const { iterable } = driven(async () => {
      throw e;
    });
    expect(errorMessage(await text(toReadableStream(iterable)))).toEqual({
      error: "unknown error",
      error_type: "object",
    });
  });

  it("a cancel after the error message was queued does not call return()", async () => {
    const { iterable, calls } = driven(async () => {
      throw new Error("boom");
    });
    const reader = toReadableStream(iterable).getReader();
    await tick(); // the error message is queued and close() requested
    await reader.cancel();
    expect(calls.return).toBe(0);
  });

  it("an event that cannot be serialized sends an error message and stops the run once", async () => {
    const bad: Record<string, unknown>[] = [
      { n: 1n },
      (() => {
        const c: Record<string, unknown> = {};
        c.self = c;
        return c;
      })(),
    ];
    for (const data of bad) {
      for (const type of ["content_delta", "run_error"]) {
        let finished = 0;
        async function* gen(): AsyncGenerator<SerializableEvent> {
          try {
            yield ev("run_start");
            yield ev(type, data);
            yield ev("never");
          } finally {
            finished++;
          }
        }
        const body = await text(toReadableStream(gen()));
        expect(body.startsWith('data: {"type":"run_start","data":{}}\n\n')).toBe(true);
        // Even a RUN_ERROR that failed to serialize is reported: the client never saw it.
        expect(errorMessage(body).error_type).toBe("TypeError");
        expect(body).not.toContain("never");
        expect(finished).toBe(1);
      }
    }
  });

  it("a null event (a broken iterable) is reported as an error message", async () => {
    const { iterable, calls } = driven(async () => ({
      done: false,
      value: null as unknown as SerializableEvent,
    }));
    expect(errorMessage(await text(toReadableStream(iterable))).error_type).toBe("TypeError");
    expect(calls.return).toBe(1);
  });

  it("cancel succeeds when return() throws, rejects, or is missing", async () => {
    const make = (ret: (() => unknown) | undefined): AsyncIterable<SerializableEvent> => ({
      [Symbol.asyncIterator]: () =>
        ({
          next: async () => ({ done: false, value: ev("x") }),
          ...(ret ? { return: ret } : {}),
        }) as AsyncIterator<SerializableEvent>,
    });
    for (const ret of [
      () => {
        throw new Error("sync");
      },
      () => Promise.reject(new Error("async")),
      () => ({ done: true }), // not a promise
      undefined,
    ]) {
      const reader = toReadableStream(make(ret)).getReader();
      await reader.read();
      await expect(reader.cancel()).resolves.toBeUndefined();
      const abort = new AbortController();
      const r2 = toReadableStream(make(ret), { signal: abort.signal }).getReader();
      await r2.read();
      abort.abort();
      for (let r = await r2.read(); !r.done; r = await r2.read()) {}
    }
  });

  it("payloads with CR, LF, U+2028 and any Unicode stay one data line per event", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ unit: "binary" }), { minLength: 1, maxLength: 5 }),
        async (contents) => {
          async function* gen(): AsyncGenerator<SerializableEvent> {
            for (const content of contents)
              yield ev("content_delta", { content: `${content}\r\n ` });
          }
          const body = await text(toReadableStream(gen()));
          const msgs = body.slice(0, -2).split("\n\n");
          expect(msgs).toHaveLength(contents.length);
          msgs.forEach((m, i) => {
            expect(m).not.toMatch(/[\r\n]/);
            expect(JSON.parse(m.slice(6))).toEqual({
              type: "content_delta",
              data: { content: JSON.parse(JSON.stringify(`${contents[i]}\r\n `)) },
            });
          });
        },
      ),
      { numRuns: 50 },
    );
  });

  it("a multi-megabyte event is one message", async () => {
    const big = "é".repeat(3_000_000);
    async function* gen(): AsyncGenerator<SerializableEvent> {
      yield ev("content_delta", { content: big });
    }
    const body = await text(toReadableStream(gen()));
    expect(JSON.parse(body.slice(6, -2))).toEqual({
      type: "content_delta",
      data: { content: big },
    });
  });
});

describe("toResponse options (TS-only)", () => {
  it("status and headers apply; an override in any case replaces the SSE default", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("Content-Type", "content-type", "CONTENT-TYPE", "Cache-Control"),
        fc.stringMatching(/^[a-z/]{1,20}$/),
        fc.integer({ min: 200, max: 299 }).filter((s) => s !== 204 && s !== 205),
        async (name, value, status) => {
          const res = toResponse((async function* () {})(), { status, headers: { [name]: value } });
          expect(res.status).toBe(status);
          expect(res.headers.get(name)).toBe(value); // replaced, not "default, value"
          for (const [k, v] of Object.entries(SSE_HEADERS)) {
            if (k !== name.toLowerCase()) expect(res.headers.get(k)).toBe(v);
          }
          expect(await res.text()).toBe("");
        },
      ),
      { numRuns: 30 },
    );
  });
});
