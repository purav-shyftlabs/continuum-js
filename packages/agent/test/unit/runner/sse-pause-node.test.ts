// TS-only: the SSE helpers keep a paused run's `run_state` off the wire (handed to `onPause`), and
// pipeToNodeResponse writes the same body into a Node-style response with back-pressure and abort.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  type NodeResponseLike,
  pipeToNodeResponse,
  type SerializableEvent,
  SSE_HEADERS,
  toResponse,
} from "../../../src/index.js";

type Dict = Record<string, unknown>;

const ev = (type: string, data: Dict): SerializableEvent => ({
  type,
  toDict: () => ({ type, data }),
});

async function* events(list: SerializableEvent[], onReturn?: () => void) {
  try {
    yield* list;
  } finally {
    onReturn?.();
  }
}

const jsonValue = fc.jsonValue() as fc.Arbitrary<unknown>;
const state = fc.dictionary(fc.stringMatching(/^[a-z_]{1,8}$/), jsonValue);

const parse = (body: string): Dict[] =>
  body
    .split("\n\n")
    .filter((m) => m.startsWith("data: "))
    .map((m) => JSON.parse(m.slice(6)) as Dict);

describe("onPause (TS-only)", () => {
  it("strips run_state from RUN_END, hands it to onPause, and keeps every other key", async () => {
    await fc.assert(
      fc.asyncProperty(state, fc.array(fc.jsonValue()), async (runState, interruptions) => {
        const onPause = vi.fn();
        const res = toResponse(
          events([
            ev("content_delta", { content: "a" }),
            ev("run_end", { content: "", turn_count: 1, interruptions, run_state: runState }),
          ]),
          { onPause },
        );
        const body = await res.text();
        const end = parse(body).at(-1) as { data: Dict };
        expect(Object.hasOwn(end.data, "run_state")).toBe(false);
        expect(end.data).toEqual(
          JSON.parse(JSON.stringify({ content: "", turn_count: 1, interruptions })),
        );
        expect(onPause).toHaveBeenCalledTimes(1);
        expect(onPause.mock.calls[0]?.[0]).toBe(runState);
      }),
      { numRuns: 30 },
    );
  });

  it("a RUN_END with no run_state is sent as it is and onPause is not called", async () => {
    const onPause = vi.fn();
    const body = await toResponse(events([ev("run_end", { content: "x", turn_count: 1 })]), {
      onPause,
    }).text();
    expect((parse(body)[0] as { data: Dict }).data).toEqual({ content: "x", turn_count: 1 });
    expect(onPause).not.toHaveBeenCalled();
  });

  it("an onPause that throws ends the body with an error message and stops the run", async () => {
    const returned = vi.fn();
    const body = await toResponse(
      events([ev("run_end", { content: "", run_state: { a: 1 } }), ev("extra", {})], returned),
      {
        onPause: () => {
          throw new Error("store down");
        },
      },
    ).text();
    expect(body).toContain("event: error");
    expect(body).toContain("store down");
    expect(body).not.toContain("run_state");
    expect(returned).toHaveBeenCalled();
  });
});

/** A fake ServerResponse: `write` returns false on the chosen calls and drains on the next tick. */
function fakeRes(full: Set<number>) {
  const chunks: string[] = [];
  const listeners: Record<string, (() => void)[]> = {};
  const res = {
    status: 0,
    headers: {} as Record<string, string>,
    ended: false,
    chunks,
    writeHead(status: number, headers: Record<string, string>) {
      res.status = status;
      res.headers = headers;
    },
    write(chunk: Uint8Array) {
      chunks.push(new TextDecoder().decode(chunk));
      if (!full.has(chunks.length)) return true;
      setTimeout(() => res.emit("drain"), 0);
      return false;
    },
    end() {
      res.ended = true;
    },
    once(event: string, listener: () => void) {
      listeners[event] = [...(listeners[event] ?? []), listener];
    },
    emit(event: string) {
      const ls = listeners[event] ?? [];
      listeners[event] = [];
      for (const l of ls) l();
    },
  };
  return res;
}

describe("pipeToNodeResponse (TS-only)", () => {
  it("writes the same body as toResponse, with SSE headers, under any back-pressure", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z ]{0,6}$/), { maxLength: 6 }),
        fc.uniqueArray(fc.integer({ min: 1, max: 8 })),
        async (parts, full) => {
          const list = () => parts.map((content) => ev("content_delta", { content }));
          const expected = await toResponse(events(list())).text();
          const res = fakeRes(new Set(full));
          await pipeToNodeResponse(res as NodeResponseLike, events(list()), {
            headers: { "x-test": "1" },
          });
          expect(res.chunks.join("")).toBe(expected);
          expect(res.status).toBe(200);
          expect(res.headers).toEqual({ ...SSE_HEADERS, "x-test": "1" });
          expect(res.ended).toBe(true);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("a client disconnect stops the run and does not end the response", async () => {
    const returned = vi.fn();
    const res = fakeRes(new Set([1]));
    async function* slow() {
      try {
        // Endless, but suspended at a yield between events, where `return()` can stop it.
        for (let i = 0; ; i++) {
          yield ev("content_delta", { content: String(i) });
          await new Promise((r) => setTimeout(r, 2));
        }
      } finally {
        returned();
      }
    }
    const done = pipeToNodeResponse(res as NodeResponseLike, slow(), { status: 201 });
    await new Promise((r) => setTimeout(r, 20));
    res.emit("close");
    await done;
    expect(returned).toHaveBeenCalled();
    expect(res.ended).toBe(false);
    expect(res.status).toBe(201);
  });
});
