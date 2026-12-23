// TS-only: useAgent rendered for real (react-dom's client renderer, real effects and state) against
// a fake SSE endpoint: status
// transitions, request shape and body merging, RUN_ERROR, server error messages, HTTP and network
// failures, stop, send while streaming, double send, and unmount mid-stream (request aborted, no
// state update after unmount). Texts are generated.
import fc from "fast-check";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ev, type FakeCall, fakeEndpoint, flush, render } from "./use-agent-harness.js";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
// react-dom reads `window.event` (update priority) and `window.HTMLIFrameElement` (focus tracking).
beforeEach(() => vi.stubGlobal("window", { HTMLIFrameElement: class {} }));
afterEach(() => vi.unstubAllGlobals());

describe("useAgent rendered (TS-only)", () => {
  it("streams a run: idle -> streaming -> done, with the request shape and merged body", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string(),
        fc.array(fc.string(), { minLength: 1, maxLength: 4 }),
        fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/), fc.string()),
        async (input, parts, extra) => {
          const { calls } = fakeEndpoint();
          const h = render({ api: "/api/chat", body: { ...extra, input: "overridden" } });
          expect(h.result.current.status).toBe("idle");
          let sent!: Promise<void>;
          act(() => {
            sent = h.result.current.send(input);
          });
          expect(h.result.current.status).toBe("streaming");
          await flush();
          const call = calls[0] as FakeCall;
          expect(call.url).toBe("/api/chat");
          expect(call.init.method).toBe("POST");
          expect(call.init.headers).toEqual({ "content-type": "application/json" });
          expect(JSON.parse(call.init.body as string)).toEqual({ ...extra, input });
          call.push(ev("run_start", { input }));
          for (const content of parts) call.push(ev("content_delta", { content }));
          await flush();
          expect(h.result.current.content).toBe(parts.join(""));
          expect(h.result.current.status).toBe("streaming");
          call.push(ev("run_end", { content: "", turn_count: 1 }));
          call.end();
          await act(() => sent);
          expect(h.result.current.status).toBe("done");
          expect(h.result.current.messages).toEqual([
            { role: "user", content: input },
            { role: "assistant", content: parts.join("") },
          ]);
          expect(h.result.current.events.map((e) => e.type)).toEqual([
            "run_start",
            ...parts.map(() => "content_delta"),
            "run_end",
          ]);
          h.unmount();
        },
      ),
      { numRuns: 10 },
    );
  });

  it("send uses the latest options after a rerender", async () => {
    const { calls } = fakeEndpoint();
    const h = render({ api: "/a", body: { sessionId: "one" } });
    h.rerender({ api: "/b", body: { sessionId: "two" } });
    act(() => void h.result.current.send("hi"));
    await flush();
    expect(calls[0]?.url).toBe("/b");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ sessionId: "two", input: "hi" });
    h.unmount();
  });

  it("RUN_ERROR sets the error and the status stays error after the stream ends", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), async (message) => {
        const { calls } = fakeEndpoint();
        const h = render({ api: "/x" });
        let sent!: Promise<void>;
        act(() => {
          sent = h.result.current.send("q");
        });
        await flush();
        calls[0]?.push(ev("run_error", { error: message, error_type: "AgentExecutionError" }));
        calls[0]?.push(ev("run_end", { content: "", turn_count: 0 }));
        calls[0]?.end();
        await act(() => sent);
        expect(h.result.current.status).toBe("error");
        expect(h.result.current.error?.message).toBe(message);
        h.unmount();
      }),
      { numRuns: 10 },
    );
  });

  it("a server error message, a non-2xx, a network error or a rejected fetch set error", async () => {
    const cases: [string, (c: FakeCall) => void, (() => Promise<Response>) | undefined, string][] =
      [
        [
          "event",
          (c) => c.raw('event: error\ndata: {"error":"boom","error_type":"X"}\n\n'),
          undefined,
          "boom",
        ],
        ["network", (c) => c.fail(new TypeError("network down")), undefined, "network down"],
        [
          "http",
          () => undefined,
          async () => new Response("nope", { status: 500 }),
          "HTTP 500: nope",
        ],
        ["reject", () => undefined, () => Promise.reject(new TypeError("offline")), "offline"],
        ["non-error", () => undefined, () => Promise.reject("plain string"), "plain string"],
      ];
    for (const [, act_, respond, message] of cases) {
      const { calls } = fakeEndpoint(respond ? { respond } : {});
      const h = render({ api: "/x" });
      let sent!: Promise<void>;
      act(() => {
        sent = h.result.current.send("q");
      });
      await flush();
      if (calls[0]) act_(calls[0]);
      await act(() => sent);
      expect(h.result.current.status).toBe("error");
      expect(h.result.current.error).toBeInstanceOf(Error);
      expect(h.result.current.error?.message).toBe(message);
      h.unmount();
    }
  });

  it("an empty stream finishes as done with an empty reply", async () => {
    const { calls } = fakeEndpoint();
    const h = render({ api: "/x" });
    let sent!: Promise<void>;
    act(() => {
      sent = h.result.current.send("q");
    });
    await flush();
    calls[0]?.end();
    await act(() => sent);
    expect([h.result.current.status, h.result.current.content]).toEqual(["done", ""]);
    h.unmount();
  });

  for (const abortErrorsBody of [true, false]) {
    it(`stop mid-stream aborts the request and ignores later events (abort errors body: ${abortErrorsBody})`, async () => {
      const { calls } = fakeEndpoint({ abortErrorsBody });
      const h = render({ api: "/x" });
      let sent!: Promise<void>;
      act(() => {
        sent = h.result.current.send("q");
      });
      await flush();
      calls[0]?.push(ev("content_delta", { content: "partial" }));
      await flush();
      act(() => h.result.current.stop());
      expect(h.result.current.status).toBe("idle");
      expect(calls[0]?.init.signal?.aborted).toBe(true);
      calls[0]?.push(ev("content_delta", { content: " late" }));
      calls[0]?.end();
      await act(() => sent);
      expect([h.result.current.status, h.result.current.content]).toEqual(["idle", "partial"]);
      act(() => h.result.current.stop()); // idle: nothing to stop
      expect(h.result.current.status).toBe("idle");
      h.unmount();
    });
  }

  it("send while streaming aborts the first run; its late events never land", async () => {
    const { calls } = fakeEndpoint({ abortErrorsBody: false });
    const h = render({ api: "/x" });
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = h.result.current.send("one");
    });
    await flush();
    calls[0]?.push(ev("content_delta", { content: "A" }));
    await flush();
    act(() => {
      second = h.result.current.send("two");
    });
    await flush();
    expect(calls[0]?.init.signal?.aborted).toBe(true);
    calls[0]?.push(ev("content_delta", { content: "LATE" }));
    calls[0]?.end();
    calls[1]?.push(ev("content_delta", { content: "B" }));
    calls[1]?.end();
    await act(() => Promise.all([first, second]));
    expect(h.result.current.status).toBe("done");
    expect(h.result.current.messages).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: "A" },
      { role: "user", content: "two" },
      { role: "assistant", content: "B" },
    ]);
    // stop() after the second run finished must not touch a stale controller.
    act(() => h.result.current.stop());
    expect(h.result.current.status).toBe("done");
    h.unmount();
  });

  it("two sends in the same tick: only the second request streams", async () => {
    const { calls, fetchMock } = fakeEndpoint();
    const h = render({ api: "/x" });
    let sends!: Promise<unknown>;
    act(() => {
      sends = Promise.all([h.result.current.send("one"), h.result.current.send("two")]);
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls[0]?.init.signal?.aborted).toBe(true);
    calls[1]?.push(ev("content_delta", { content: "B" }));
    calls[1]?.end();
    await act(() => sends);
    expect(h.result.current.status).toBe("done");
    expect(h.result.current.messages.map((m) => m.content)).toEqual(["one", "", "two", "B"]);
    h.unmount();
  });

  it("unmount mid-stream aborts the request; nothing updates state afterwards", async () => {
    for (const abortErrorsBody of [true, false]) {
      const errors = vi.spyOn(console, "error");
      const { calls } = fakeEndpoint({ abortErrorsBody });
      const h = render({ api: "/x" });
      let sent!: Promise<void>;
      act(() => {
        sent = h.result.current.send("q");
      });
      await flush();
      calls[0]?.push(ev("content_delta", { content: "x" }));
      await flush();
      const before = h.renders();
      h.unmount();
      expect(calls[0]?.init.signal?.aborted).toBe(true);
      calls[0]?.push(ev("content_delta", { content: "after" }));
      calls[0]?.end();
      await sent;
      await flush();
      expect(h.renders()).toBe(before);
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
    }
  });

  it("unmount before any send is harmless", () => {
    fakeEndpoint();
    render({ api: "/x" }).unmount();
  });
});
