// TS-only: the frontend streaming pair. `toResponse` / `toReadableStream` (agent) encode an event
// stream as SSE and `readAgentStream` (react/client) decodes it back to the same `toDict()` wire
// form, however the bytes are chunked; client abort stops the producer; errors end the stream.
import {
  AgentEvent,
  EventType,
  SSE_HEADERS,
  toReadableStream,
  toResponse,
} from "@shyftlabs/continuum-agent";
import { AgentStreamError, readAgentStream } from "@shyftlabs/continuum-react/client";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const event = fc
  .record({
    type: fc.constantFrom(...Object.values(EventType)),
    // Any UTF-16 (lone surrogates, U+2028, CR/LF) and multi-byte text split across chunks.
    agentName: fc.string({ unit: "binary" }),
    runId: fc.string(),
    data: fc.dictionary(
      fc.string({ unit: "binary" }),
      fc.oneof(fc.jsonValue(), fc.string({ unit: "binary" })),
    ),
    traceId: fc.option(fc.string()),
  })
  .map((init) => new AgentEvent(init));

async function* fromArray<T>(items: T[]): AsyncGenerator<T> {
  yield* items;
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The same bytes, cut at the given offsets (UTF-8 sequences and CRLFs may be split). */
function rechunk(bytes: Uint8Array, cuts: number[]): ReadableStream<Uint8Array> {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b);
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const p of [...points, bytes.length]) {
    parts.push(bytes.slice(at, p));
    at = p;
  }
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const wire = (e: AgentEvent): unknown => JSON.parse(JSON.stringify(e.toDict()));

describe("SSE round trip (TS-only)", () => {
  it("readAgentStream(toResponse(events)) gives every event's toDict, in order, for any chunking", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(event, { maxLength: 8 }),
        fc.array(fc.nat(), { maxLength: 12 }),
        async (events, cuts) => {
          const bytes = await bytesOf(toReadableStream(fromArray(events)));
          const decoded = await collect(readAgentStream(rechunk(bytes, cuts)));
          expect(decoded).toEqual(events.map(wire));
        },
      ),
      { numRuns: 100 },
    );
  });

  it("toResponse sets the SSE headers and merges extra ones", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z]{1,10}$/),
        fc.array(event, { maxLength: 3 }),
        async (value, events) => {
          const res = toResponse(fromArray(events), { headers: { "x-run": value } });
          expect(res.status).toBe(200);
          for (const [k, v] of Object.entries(SSE_HEADERS)) expect(res.headers.get(k)).toBe(v);
          expect(res.headers.get("x-run")).toBe(value);
          expect(await collect(readAgentStream(res))).toEqual(events.map(wire));
        },
      ),
      { numRuns: 20 },
    );
  });

  it("a client that stops reading cancels the body and stops the producer", async () => {
    await fc.assert(
      fc.asyncProperty(event, fc.integer({ min: 1, max: 5 }), async (ev, take) => {
        let produced = 0;
        let stopped = false;
        async function* endless(): AsyncGenerator<AgentEvent> {
          try {
            for (;;) {
              produced++;
              yield ev;
            }
          } finally {
            stopped = true;
          }
        }
        const got: unknown[] = [];
        for await (const e of readAgentStream(toResponse(endless()))) {
          got.push(e);
          if (got.length === take) break;
        }
        expect(got).toHaveLength(take);
        expect(stopped).toBe(true);
        expect(produced).toBeLessThanOrEqual(take + 2); // pulled one at a time, not drained
      }),
      { numRuns: 20 },
    );
  });

  it("an aborted signal (request.signal) closes the body and stops the producer", async () => {
    let stopped = false;
    async function* endless(): AsyncGenerator<AgentEvent> {
      try {
        for (;;)
          yield new AgentEvent({ type: EventType.CONTENT_DELTA, agentName: "a", runId: "r" });
      } finally {
        stopped = true;
      }
    }
    const abort = new AbortController();
    const reader = toReadableStream(endless(), { signal: abort.signal }).getReader();
    await reader.read();
    abort.abort();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {}
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopped).toBe(true);
  });

  it("after the runner's RUN_ERROR (and RUN_END) the stream just ends", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.string(), async (message, runId) => {
        async function* failing(): AsyncGenerator<AgentEvent> {
          const ev = (
            type: (typeof EventType)[keyof typeof EventType],
            data: Record<string, unknown>,
          ) => new AgentEvent({ type, agentName: "a", runId, data });
          yield ev(EventType.RUN_START, { input: "x" });
          yield ev(EventType.RUN_ERROR, { error: message, error_type: "AgentExecutionError" });
          yield ev(EventType.RUN_END, { content: "", turn_count: 0 });
          throw new Error(message);
        }
        const got = (await collect(readAgentStream(toResponse(failing())))) as {
          type: string;
          data: unknown;
        }[];
        expect(got.map((e) => e.type)).toEqual(["run_start", "run_error", "run_end"]);
        expect(got[1]?.data).toEqual({ error: message, error_type: "AgentExecutionError" });
      }),
      { numRuns: 30 },
    );
  });

  it("an error with no RUN_ERROR event reaches the client as AgentStreamError", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.array(event, { maxLength: 3 }), async (message, events) => {
        async function* failing(): AsyncGenerator<AgentEvent> {
          yield* events.filter((e) => e.type !== EventType.RUN_ERROR);
          const e = new Error(message);
          e.name = "WorkflowError";
          throw e;
        }
        const got: unknown[] = [];
        const err = await (async () => {
          try {
            for await (const e of readAgentStream(toResponse(failing()))) got.push(e);
          } catch (e) {
            return e;
          }
          return null;
        })();
        expect(err).toBeInstanceOf(AgentStreamError);
        expect((err as AgentStreamError).message).toBe(message);
        expect((err as AgentStreamError).errorType).toBe("WorkflowError");
        expect(got).toEqual(events.filter((e) => e.type !== EventType.RUN_ERROR).map(wire));
      }),
      { numRuns: 30 },
    );
  });

  it("a non-2xx response throws AgentStreamError with the status", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 400, max: 599 }),
        fc.stringMatching(/^[a-z ]{0,20}$/),
        async (status, text) => {
          await expect(
            collect(readAgentStream(new Response(text, { status }))),
          ).rejects.toMatchObject({
            name: "AgentStreamError",
            errorType: "HTTPError",
            message: `HTTP ${status}: ${text}`.trim(),
          });
        },
      ),
      { numRuns: 20 },
    );
  });
});
