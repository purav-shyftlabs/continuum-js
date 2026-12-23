// TS-only: the useAgent test harness: a fake SSE endpoint and a real react-dom render of the hook.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Mock, vi } from "vitest";
import type { AgentEventDict } from "../../src/read-stream.js";
import { type UseAgentOptions, type UseAgentResult, useAgent } from "../../src/use-agent.js";

const enc = new TextEncoder();
export const ev = (type: string, data: Record<string, unknown> = {}): AgentEventDict => ({
  type,
  agent_name: "a",
  run_id: "r",
  data,
  timestamp: "2026-01-01T00:00:00",
  trace_id: null,
  span_id: null,
});

/** One request to the fake endpoint: push SSE events into its body, end or fail it. */
export interface FakeCall {
  url: string;
  init: RequestInit;
  push(e: AgentEventDict): void;
  raw(text: string): void;
  end(): void;
  fail(e: unknown): void;
}

/**
 * Stub `fetch`: every call gets a streaming SSE response. `abortErrorsBody` (true for a real
 * fetch) errors the body when the request's signal aborts.
 */
export function fakeEndpoint(
  opts: { abortErrorsBody?: boolean; respond?: () => Promise<Response> } = {},
): { calls: FakeCall[]; fetchMock: Mock } {
  const calls: FakeCall[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
    if (opts.respond) return opts.respond();
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    const signal = init.signal as AbortSignal;
    if (opts.abortErrorsBody ?? true) {
      signal.addEventListener("abort", () => ctrl.error(new DOMException("aborted", "AbortError")));
    }
    const safe = (f: () => void) => {
      try {
        f();
      } catch {
        // the body is already closed or errored
      }
    };
    calls.push({
      url,
      init,
      push: (e) => safe(() => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`))),
      raw: (t) => safe(() => ctrl.enqueue(enc.encode(t))),
      end: () => safe(() => ctrl.close()),
      fail: (e) => safe(() => ctrl.error(e)),
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

/** Where {@link Probe} reports: its latest useAgent result and its render count. */
export interface ProbeOut {
  current: UseAgentResult;
  renders: number;
}

export function Probe({ o, out }: { o: UseAgentOptions; out: ProbeOut }): null {
  out.renders++;
  out.current = useAgent(o);
  return null;
}

/**
 * The root container. Probe renders no DOM, so react-dom only registers its event listeners on the
 * container: a stub instead of a DOM library (happy-dom/jsdom, as vitest optional peers, split the
 * workspace's vitest into two copies).
 */
export function container(): Element {
  const noop = (): void => undefined;
  const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop };
  return {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: doc,
    addEventListener: noop,
    removeEventListener: noop,
  } as unknown as Element;
}

/** What {@link render} returns. */
export interface Rendered {
  result: ProbeOut;
  renders(): number;
  rerender(o: UseAgentOptions): void;
  unmount(): void;
}

/** Render a component that calls useAgent; `result.current` is its latest return value. */
export function render(options: UseAgentOptions): Rendered {
  const result: ProbeOut = { current: undefined as unknown as UseAgentResult, renders: 0 };
  const root = createRoot(container());
  act(() => root.render(createElement(Probe, { o: options, out: result })));
  return {
    result,
    renders: () => result.renders,
    rerender: (o: UseAgentOptions) =>
      act(() => root.render(createElement(Probe, { o, out: result }))),
    unmount: () => act(() => root.unmount()),
  };
}

/** Let fetch, the stream reads and React's updates settle. */
export const flush = (): Promise<void> =>
  act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  });
