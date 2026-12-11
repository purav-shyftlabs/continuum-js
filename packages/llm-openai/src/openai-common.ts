// Pieces OpenAIProvider and GeminiProvider share (Python duplicates them in both modules):
// the SDK error mapping, the streaming tool-call accumulator and the stream loop.
import {
  LLMAuthenticationError,
  LLMContextLengthError,
  LLMError,
  type LLMErrorOptions,
  LLMInvalidRequestError,
  LLMRateLimitError,
  LLMServiceUnavailableError,
  LLMTimeoutError,
  type OpenAIChunkLike,
  providerExtras,
  StreamChunk,
  type ToolCall,
} from "@continuum/llm";
import OpenAI from "openai";

/**
 * The HTTP(S) agents every OpenAI SDK client in the process shares (providers are built per call),
 * as a function of the request URL (node-fetch accepts one), so http:// base URLs work too.
 * Two fixes over the SDK default on Node: idle sockets stay open until the server closes them (the
 * default drops them after 4 s, so every chat after a pause paid a new TCP + TLS handshake), and
 * happy eyeballs waits 1 s per address instead of 250 ms (with a 280 ms round trip every attempt was
 * cut short, so a connect took about 3 x 250 ms). Undefined where `node:http(s)` is unavailable.
 */
export const sharedHttpAgent: ((url: URL) => unknown) | undefined = makeHttpAgent();

function makeHttpAgent(): ((url: URL) => unknown) | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const http = proc?.getBuiltinModule?.("node:http") as typeof import("node:http") | undefined;
  const https = proc?.getBuiltinModule?.("node:https") as typeof import("node:https") | undefined;
  if (!http || !https) return undefined;
  const options = {
    keepAlive: true,
    autoSelectFamilyAttemptTimeout: 1000,
  } as import("node:https").AgentOptions;
  const plain = new http.Agent(options);
  const secure = new https.Agent(options);
  return (url) => (url.protocol === "http:" ? plain : secure);
}

/** A `fetch` the SDK can be handed (08-WP5 cassettes replay through it). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const LF = 10;
const CR = 13;
const EXTRA_LF = new Uint8Array([LF]);

/**
 * Re-yield an SSE body, adding one `\n` whenever the bytes so far end in a blank line. openai@4's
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

/**
 * Install {@link flushSseEvents} on an SDK client: wraps its fetch (the SDK default with our
 * `httpAgent`, a caller's fetch, or the timing probe) and swaps the body of event-stream responses.
 */
export function flushSseOn(client: OpenAI): void {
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

/** Error codes that mean "this model does not accept that parameter". */
const UNSUPPORTED_PARAM_CODES = new Set(["unsupported_parameter", "unsupported_value"]);

/**
 * The parameter a 400 rejected, or null if it is not one. OpenAI reports these in structured form
 * (`code` is unsupported_parameter/unsupported_value, `param` names the kwarg), so this reads the
 * body instead of pattern-matching the message.
 */
export function rejectedParam(e: unknown): string | null {
  if (!(e instanceof OpenAI.BadRequestError)) return null;
  if (!UNSUPPORTED_PARAM_CODES.has(e.code as string)) return null;
  return typeof e.param === "string" && e.param ? e.param : null;
}

/**
 * Python `_handle_exception`: classify an SDK error into the LLM error taxonomy. Returns the error
 * to throw (always wrapping, with `originalError`/`cause` set). `excludeRejectedParam` is OpenAI's
 * guard that keeps an unsupported-parameter 400 (whose message contains "token") from being
 * misreported as a context-length error; Gemini has no such guard.
 */
export function mapOpenAIError(
  e: unknown,
  model: string,
  provider: string,
  ctx: Record<string, unknown>,
  excludeRejectedParam: boolean,
): LLMError {
  const err = e instanceof Error ? e : new Error(String(e));
  const opts: LLMErrorOptions = { model, provider, originalError: err, context: ctx };
  const msg = err.message;
  if (e instanceof OpenAI.AuthenticationError) return new LLMAuthenticationError(msg, opts);
  if (e instanceof OpenAI.RateLimitError) return new LLMRateLimitError(msg, opts);
  // Before the connection check: APIConnectionTimeoutError extends APIConnectionError.
  if (e instanceof OpenAI.APIConnectionTimeoutError) return new LLMTimeoutError(msg, opts);
  if (e instanceof OpenAI.BadRequestError) {
    const lower = msg.toLowerCase();
    const contextLike = lower.includes("context") || lower.includes("token");
    if (contextLike && !(excludeRejectedParam && rejectedParam(e) !== null)) {
      return new LLMContextLengthError(msg, opts);
    }
    return new LLMInvalidRequestError(msg, opts);
  }
  if (e instanceof OpenAI.APIConnectionError || e instanceof OpenAI.InternalServerError) {
    return new LLMServiceUnavailableError(msg, opts);
  }
  return new LLMError(msg, opts);
}

/** One tool call being assembled from streaming deltas. */
export interface ToolCallAcc {
  id: string;
  name: string;
  arguments: string;
  extras: Record<string, unknown>;
}

/** A raw streaming tool-call delta. */
export interface ToolCallDelta {
  index: number;
  id?: string | null;
  function?: { name?: string | null; arguments?: string | null; [k: string]: unknown } | null;
}

/** Merge one raw tool-call delta into the accumulator. */
export function accumulateToolCall(acc: Map<number, ToolCallAcc>, raw: ToolCallDelta): void {
  let entry = acc.get(raw.index);
  if (!entry) {
    entry = { id: "", name: "", arguments: "", extras: {} };
    acc.set(raw.index, entry);
  }
  if (raw.id) entry.id = raw.id;
  if (raw.function) {
    if (raw.function.name) entry.name += raw.function.name;
    if (raw.function.arguments) entry.arguments += raw.function.arguments;
    // Provider state (e.g. Gemini's thought_signature) rides on whichever delta carries it, usually
    // the first, while later deltas stream only argument text. Merge rather than overwrite.
    Object.assign(entry.extras, providerExtras(raw.function));
  }
}

/** The accumulated tool calls, ordered by index. */
export function buildToolCallsFromAcc(acc: Map<number, ToolCallAcc>): ToolCall[] {
  return [...acc.keys()]
    .sort((a, b) => a - b)
    .map((i) => {
      const e = acc.get(i) as ToolCallAcc;
      return {
        id: e.id,
        type: "function" as const,
        function: { name: e.name, arguments: e.arguments, ...e.extras },
      };
    });
}

type StreamChunkLike = OpenAIChunkLike & {
  choices?: { delta?: { tool_calls?: ToolCallDelta[] | null } | null }[] | null;
};

/**
 * The OpenAI/Gemini stream loop: a content chunk per non-empty delta, then one final chunk with
 * the accumulated tool calls, or (when no tool calls) the finish reason. `onFinish` runs before that
 * finish-reason chunk (OpenAI's budget warning) with whether any content was emitted.
 */
export async function* streamChunks(
  response: AsyncIterable<unknown>,
  onFinish?: (finishReason: string, emittedContent: boolean) => void,
): AsyncGenerator<StreamChunk> {
  const acc = new Map<number, ToolCallAcc>();
  let finishReason: string | null = null;
  let emitted = false;
  for await (const raw of response) {
    const chunk = raw as StreamChunkLike;
    const choice = chunk.choices?.length ? chunk.choices[0] : null;
    const delta = choice ? choice.delta : null;
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (delta?.tool_calls) for (const tc of delta.tool_calls) accumulateToolCall(acc, tc);
    if (delta?.content) {
      emitted = true;
      yield StreamChunk.parse({
        id: chunk.id,
        model: chunk.model,
        content: delta.content,
        role: delta.role,
        is_finished: false,
      });
    }
  }
  if (acc.size > 0) {
    yield StreamChunk.parse({
      tool_calls: buildToolCallsFromAcc(acc),
      finish_reason: finishReason || "tool_calls",
      is_finished: true,
    });
  } else if (finishReason) {
    onFinish?.(finishReason, emitted);
    yield StreamChunk.parse({ finish_reason: finishReason, is_finished: true });
  }
}

/**
 * Split Python-style kwargs into SDK create params and request options: `timeout` (seconds) becomes
 * the per-request option in ms, and `extra_body` is merged into the body at the top level.
 */
export function toSdkCall(
  messages: unknown[],
  kwargs: Record<string, unknown>,
  signal?: AbortSignal,
): { params: Record<string, unknown>; options: { timeout?: number; signal?: AbortSignal } } {
  const { timeout, extra_body: extraBody, ...rest } = kwargs;
  const params = { messages, ...rest, ...(extraBody as Record<string, unknown> | undefined) };
  const options: { timeout?: number; signal?: AbortSignal } = {};
  if (typeof timeout === "number") options.timeout = timeout * 1000;
  if (signal) options.signal = signal;
  return { params, options };
}
