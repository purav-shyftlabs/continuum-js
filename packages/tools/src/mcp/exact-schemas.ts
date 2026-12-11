// Exact tools/list schemas for the pinning digests (security finding F3). The MCP SDK parses every
// message with JSON.parse, which reads `1.0` as `1` and rounds ints beyond 2**53; Python keeps both,
// so the digests (and pin files) would differ. This taps the wire text each transport receives,
// re-reads tools/list inputSchemas exactly and records them for `toolDigest`.
import { isPlainObject, pyDeepEqual, pyJsonLoads } from "@shyftlabs/continuum-core";
import { setExactInputSchema } from "../hardening.js";
import type { MCPTool } from "../types.js";

/** The `fetch` signature the HTTP transports call. */
export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Records the exact inputSchema of each tool a server's tools/list responses carried, by name. */
export class ExactSchemaTap {
  private readonly latest = new Map<string, unknown>();

  /** One JSON-RPC message (or batch) as text; only tools/list results are kept. */
  feed(text: string): void {
    if (!text.includes('"inputSchema"')) return;
    let message: unknown;
    try {
      message = pyJsonLoads(text, { exactFloats: true });
    } catch {
      return; // the SDK reports malformed messages itself
    }
    for (const m of Array.isArray(message) ? message : [message]) {
      const tools = isPlainObject(m) && isPlainObject(m.result) ? m.result.tools : null;
      if (!Array.isArray(tools)) continue;
      for (const t of tools) {
        if (isPlainObject(t) && typeof t.name === "string") this.latest.set(t.name, t.inputSchema);
      }
    }
  }

  /** Attach the recorded exact schema to each tool it still describes (same values as parsed). */
  attach(tools: readonly MCPTool[]): void {
    for (const tool of tools) {
      if (!this.latest.has(tool.name)) continue;
      const exact = this.latest.get(tool.name);
      // JSON round trip: exact numbers back to JS numbers, to compare with what the SDK parsed.
      const plain = exact === undefined ? undefined : JSON.parse(JSON.stringify(exact));
      if (!pyDeepEqual(plain, tool.inputSchema)) continue;
      setExactInputSchema(tool, exact);
      // The SDK's zod parse moves declared keys (type, properties, required) first; Python keeps
      // the server's key order, which reaches the LLM request body.
      tool.inputSchema = plain;
    }
  }

  /** Wrap a session's `listTools` so every result carries the exact schemas. */
  wrapSession(session: {
    listTools(params?: unknown, options?: unknown): Promise<{ tools: MCPTool[] }>;
  }): void {
    const listTools = session.listTools.bind(session);
    session.listTools = async (params, options) => {
      const result = await listTools(params, options);
      this.attach(result.tools);
      return result;
    };
  }

  /** Tap the SDK stdio transport's read buffer (lines are fed before the SDK parses them). */
  tapStdio(transport: object): void {
    const buffer = (transport as { _readBuffer?: { append?: (chunk: Uint8Array) => void } })
      ._readBuffer;
    const append = buffer?.append;
    // shortcut: relies on the SDK's private ReadBuffer; without it digests fall back to JS numbers.
    if (buffer === undefined || typeof append !== "function") return;
    const lines = new LineFeeder((line) => this.feed(line));
    buffer.append = (chunk: Uint8Array) => {
      append.call(buffer, chunk);
      lines.push(chunk);
    };
  }

  /** A fetch whose JSON and SSE response bodies are fed (chunk by chunk, before the SDK reads them). */
  wrapFetch(base?: FetchLike): FetchLike {
    return async (url, init) => {
      const res = await (base ?? fetch)(url, init);
      const type = res.headers.get("content-type") ?? "";
      const sse = type.includes("text/event-stream");
      if (!res.ok || res.body === null || !(sse || type.includes("application/json"))) return res;
      const sink = sse ? new SseFeeder((data) => this.feed(data)) : new TextCollector(this);
      const body = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform: (chunk, controller) => {
            sink.push(chunk);
            controller.enqueue(chunk);
          },
          flush: () => sink.end(),
        }),
      );
      const wrapped = new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      Object.defineProperty(wrapped, "url", { value: res.url });
      return wrapped;
    };
  }
}

/** Splits a byte stream into `\n`-terminated lines (a trailing `\r` dropped, as the SDK does). */
class LineFeeder {
  private readonly decoder = new TextDecoder();
  private pending = "";
  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Uint8Array): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    for (let i = this.pending.indexOf("\n"); i !== -1; i = this.pending.indexOf("\n")) {
      this.onLine(this.pending.slice(0, i).replace(/\r$/, ""));
      this.pending = this.pending.slice(i + 1);
    }
  }
}

/** Server-sent events: the `data:` lines of each event, joined with `\n`, on the blank line. */
class SseFeeder {
  private readonly lines: LineFeeder;
  private data: string[] = [];
  constructor(onData: (data: string) => void) {
    this.lines = new LineFeeder((line) => {
      if (line === "") {
        if (this.data.length > 0) onData(this.data.join("\n"));
        this.data = [];
      } else if (line.startsWith("data:")) {
        this.data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      }
    });
  }

  push(chunk: Uint8Array): void {
    this.lines.push(chunk);
  }

  end(): void {}
}

/** A whole JSON body, fed when the stream ends (before the SDK's `response.json()` resolves). */
class TextCollector {
  private readonly decoder = new TextDecoder();
  private text = "";
  constructor(private readonly tap: ExactSchemaTap) {}

  push(chunk: Uint8Array): void {
    this.text += this.decoder.decode(chunk, { stream: true });
  }

  end(): void {
    this.tap.feed(this.text + this.decoder.decode());
  }
}
