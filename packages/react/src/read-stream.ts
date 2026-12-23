// TS-only: the browser side of `toResponse` (packages/agent/src/runner/sse.ts). Parses the
// Server-Sent Events back into the event dicts `AgentEvent.toDict()` produced. Web APIs only.

/** One streamed agent event in its wire form (`AgentEvent.toDict()`): snake_case keys. */
export interface AgentEventDict {
  /** The `EventType` value, e.g. `"content_delta"` or `"run_end"`. */
  type: string;
  agent_name: string;
  run_id: string;
  data: Record<string, unknown>;
  /** ISO 8601 timestamp, as Python's `datetime.isoformat()`. */
  timestamp: string;
  trace_id: string | null;
  span_id: string | null;
}

/**
 * The server stream failed without a RUN_ERROR event (sent as an SSE `event: error` message), the
 * response was not a 2xx or not `text/event-stream`, or a message was not an agent event.
 */
export class AgentStreamError extends Error {
  /**
   * The server-side error class name; `"HTTPError"` for a non-2xx response, `"ContentTypeError"`
   * for a response that is not `text/event-stream`, `"ParseError"` for a message that is not an
   * agent event.
   */
  readonly errorType: string;

  constructor(message: string, errorType: string) {
    super(message);
    this.name = "AgentStreamError";
    this.errorType = errorType;
  }
}

/** Parse one message's data; anything but a JSON object is a protocol error, not an agent event. */
function parseData(data: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    value = undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentStreamError(
      `Invalid SSE data, not a JSON object: ${data.slice(0, 200)}`,
      "ParseError",
    );
  }
  return value as Record<string, unknown>;
}

/**
 * Read an SSE agent stream (a `fetch` Response or its body) as agent event dicts, in order.
 * Throws {@link AgentStreamError} for a non-2xx response, a response that is not
 * `text/event-stream`, a message that is not an agent event, or a server error message. Breaking
 * out of the loop cancels the body, which aborts the request.
 */
export async function* readAgentStream(
  source: Response | ReadableStream<Uint8Array>,
): AsyncGenerator<AgentEventDict, void, undefined> {
  let body: ReadableStream<Uint8Array> | null;
  // Duck-typed: a stream from another realm (a polyfill, a test DOM) is not `instanceof` this one.
  if (typeof (source as ReadableStream).getReader === "function") {
    body = source as ReadableStream<Uint8Array>;
  } else {
    const response = source as Response;
    const type = response.headers.get("content-type");
    if (!response.ok || (type !== null && !/^text\/event-stream\b/i.test(type))) {
      const text = (await response.text().catch(() => "")).slice(0, 1000);
      throw response.ok
        ? new AgentStreamError(
            `Expected text/event-stream, got ${type}: ${text}`.trim(),
            "ContentTypeError",
          )
        : new AgentStreamError(`HTTP ${response.status}: ${text}`.trim(), "HTTPError");
    }
    body = response.body;
  }
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder(); // strips a leading BOM
  // One regex per call: a shared /g regex's lastIndex would leak between concurrent streams.
  const lineEnd = /\r\n|\r|\n/g;
  let partial: string[] = []; // pieces of the line still being received
  let skipLF = false; // the last chunk ended in "\r": a "\n" starting the next one is its pair
  let data: string[] = [];
  let event = "";
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return; // an event without its closing blank line is discarded, as EventSource does
      }
      let chunk = decoder.decode(value, { stream: true });
      if (skipLF && chunk) {
        if (chunk.startsWith("\n")) chunk = chunk.slice(1);
        skipLF = false;
      }
      // Scan only the new chunk and join a long line's pieces once: linear in the event size.
      let at = 0;
      for (let m = lineEnd.exec(chunk); m; m = lineEnd.exec(chunk)) {
        partial.push(chunk.slice(at, m.index));
        const line = partial.join("");
        partial = [];
        at = lineEnd.lastIndex;
        skipLF = m[0] === "\r" && at === chunk.length;
        if (line === "") {
          const payload = data.join("\n");
          const name = event;
          data = [];
          event = "";
          if (name === "error") {
            let err: Record<string, unknown> = { error: payload };
            try {
              err = parseData(payload);
            } catch {
              // not JSON: the raw text is the message
            }
            throw new AgentStreamError(String(err.error ?? ""), String(err.error_type ?? "Error"));
          }
          // An empty data buffer dispatches nothing; other event names are not agent events.
          if (payload === "" || (name !== "" && name !== "message")) continue;
          const parsed = parseData(payload);
          if (
            typeof parsed.type !== "string" ||
            parsed.data === null ||
            typeof parsed.data !== "object"
          ) {
            throw new AgentStreamError(
              `Invalid agent event: ${payload.slice(0, 200)}`,
              "ParseError",
            );
          }
          yield parsed as unknown as AgentEventDict;
          continue;
        }
        if (line.startsWith(":")) continue; // comment / keep-alive
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let val = colon < 0 ? "" : line.slice(colon + 1);
        if (val.startsWith(" ")) val = val.slice(1);
        if (field === "data") data.push(val);
        else if (field === "event") event = val;
      }
      partial.push(chunk.slice(at));
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
