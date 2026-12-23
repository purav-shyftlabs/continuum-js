// Port of continuum/llm/headroom/client.py: a thin async HTTP client for the Headroom sidecar.
//
// The sidecar is a locally-run `headroom proxy` (loopback-only API, default http://127.0.0.1:8787).
// Contract verified against v0.29.0:
//   POST /v1/compress  {"messages": [...], "model": "..."} -> {"messages", "tokens_before",
//        "tokens_after", "tokens_saved", "compression_ratio", "transforms_applied", "ccr_hashes"}
//   GET  /v1/retrieve/{hash}?query=... -> {"original_content": "..."}
//
// This module never applies fail-open/fail-closed policy: errors propagate so the orchestrating
// compressor decides. Continuum never stores originals; they live only in the sidecar's own store.
import {
  getLogger,
  isPlainObject,
  LEVELS,
  logContent,
  pyLen,
  pySlice,
  pyStr,
  redactMedia,
} from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.llm.headroom.client");

/** A message as sent to and returned by the sidecar (OpenAI-shaped JSON). */
export type HeadroomMessage = Record<string, unknown>;

// Per-message content preview length for DEBUG payload logs: enough to see the structure and the
// before/after effect without the wall of text of a full tool result.
const DEBUG_CONTENT_PREVIEW = 220;

const get = (obj: Record<string, unknown>, key: string, dflt: unknown): unknown =>
  Object.hasOwn(obj, key) ? obj[key] : dflt;

/** One line per message: role, content preview (+true length), tool info. */
export function _compactMessages(messages: readonly HeadroomMessage[]): string {
  return messages
    .map((m, i) => {
      const parts = [`[${i}] ${pyStr(get(m, "role", "?"))}`];
      const tcs = m.tool_calls;
      if (Array.isArray(tcs) && tcs.length > 0) {
        const names = tcs
          .filter(isPlainObject)
          .map((tc) => pyStr(get((tc.function || {}) as Record<string, unknown>, "name", "?")));
        parts.push(`tool_calls=[${names.join(", ")}]`);
      }
      if (m.tool_call_id) parts.push(`tcid=${pyStr(m.tool_call_id)}`);
      const content = m.content;
      if (content !== null && content !== undefined) {
        const s = pyStr(redactMedia(content)); // TS-only: no base64 media in the preview
        const n = pyLen(s);
        if (n > DEBUG_CONTENT_PREVIEW) {
          const preview = pySlice(s, 0, DEBUG_CONTENT_PREVIEW).replaceAll("\n", "⏎");
          parts.push(`content(${n} chars): "${preview}…(+${n - DEBUG_CONTENT_PREVIEW} more)"`);
        } else {
          parts.push(`content(${n} chars): "${s}"`);
        }
      }
      return `  ${parts.join(" ")}`;
    })
    .join("\n");
}

/** Token-savings metrics returned by /v1/compress. */
export class CompressionStats {
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  compressionRatio: number;
  transformsApplied: string[];

  constructor(
    tokensBefore: number,
    tokensAfter: number,
    tokensSaved: number,
    compressionRatio: number,
    transformsApplied: string[],
  ) {
    this.tokensBefore = tokensBefore;
    this.tokensAfter = tokensAfter;
    this.tokensSaved = tokensSaved;
    this.compressionRatio = compressionRatio;
    this.transformsApplied = transformsApplied;
  }
}

/** A non-2xx sidecar response (httpx `HTTPStatusError` from `raise_for_status`). */
export class HeadroomHTTPError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string) {
    super(`HTTP ${status} for url '${url}'`);
    this.name = "HeadroomHTTPError";
    this.status = status;
    this.url = url;
  }
}

/** Options for {@link HeadroomClient}. */
export interface HeadroomClientOptions {
  /** Sidecar base URL; a trailing `/` is stripped. */
  apiBase: string;
  /** Sent as `Authorization: Bearer <key>` when set. */
  apiKey?: string | null;
  /** Per-request timeout in seconds (default 5.0). */
  timeout?: number;
  /** The fetch implementation (default `globalThis.fetch`); inject one to replay or mock. */
  fetch?: typeof fetch;
}

/**
 * Async client for the Headroom sidecar's compress/retrieve API.
 *
 * One instance per process. Throws on transport/HTTP errors: fail-open/closed policy belongs to the
 * caller.
 */
export class HeadroomClient {
  /** @internal */ readonly _base: string;
  /** @internal */ readonly _headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private closed = false;

  constructor(options: HeadroomClientOptions) {
    this._base = options.apiBase.replace(/\/+$/, "");
    this._headers = { "Content-Type": "application/json" };
    if (options.apiKey) this._headers.Authorization = `Bearer ${options.apiKey}`;
    this.timeoutMs = (options.timeout ?? 5.0) * 1000;
    this.fetchImpl = options.fetch;
  }

  private async request(url: string, init: RequestInit, raise: boolean): Promise<Response> {
    if (this.closed) throw new Error("Cannot send a request, as the client has been closed.");
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    const resp = await doFetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    if (raise && !resp.ok) throw new HeadroomHTTPError(resp.status, url);
    return resp;
  }

  /**
   * POST /v1/compress. Returns `[compressedMessages, stats, ccrHashes]`.
   *
   * `ccrHashes` is the list of hashes the sidecar issued on this call; empty for lossless
   * compression (the common JSON case).
   */
  async compress(
    messages: HeadroomMessage[],
    model: string | null | undefined,
  ): Promise<[HeadroomMessage[], CompressionStats, string[]]> {
    const payload: Record<string, unknown> = { messages };
    if (model) payload.model = model;

    if (logger.isEnabledFor(LEVELS.DEBUG)) {
      // The conversation on its way to the sidecar: withheld unless asked for.
      logger.debug(
        "headroom REQUEST (%d messages):\n%s",
        messages.length,
        logContent(_compactMessages(messages)),
      );
    }

    const resp = await this.request(
      `${this._base}/v1/compress`,
      { method: "POST", headers: this._headers, body: JSON.stringify(payload) },
      true,
    );
    const body = (await resp.json()) as Record<string, unknown>;
    const outMessages = get(body, "messages", messages) as HeadroomMessage[];

    if (logger.isEnabledFor(LEVELS.DEBUG)) {
      const shown = get(body, "messages", []) as HeadroomMessage[];
      logger.debug(
        "headroom RESPONSE (%d messages, %d→%d tokens):\n%s",
        shown.length,
        get(body, "tokens_before", 0),
        get(body, "tokens_after", 0),
        logContent(_compactMessages(shown)),
      );
    }
    const stats = new CompressionStats(
      get(body, "tokens_before", 0) as number,
      get(body, "tokens_after", 0) as number,
      get(body, "tokens_saved", 0) as number,
      get(body, "compression_ratio", 1.0) as number,
      get(body, "transforms_applied", []) as string[],
    );
    return [outMessages, stats, get(body, "ccr_hashes", []) as string[]];
  }

  /** GET /v1/retrieve/{hash}. Returns the original uncompressed content. */
  async retrieve(hashValue: string, query?: string | null): Promise<string> {
    const qs = query ? `?${new URLSearchParams({ query })}` : "";
    const resp = await this.request(
      `${this._base}/v1/retrieve/${encodeURIComponent(hashValue)}${qs}`,
      { method: "GET", headers: this._headers },
      true,
    );
    const body = (await resp.json()) as Record<string, unknown>;
    return pyStr(body.original_content || get(body, "content", ""));
  }

  /** True when the sidecar responds 200 on /health. Never throws; sends no auth header. */
  async healthCheck(): Promise<boolean> {
    try {
      const resp = await this.request(`${this._base}/health`, { method: "GET" }, false);
      return resp.status === 200;
    } catch (e) {
      logger.debug("Headroom sidecar health check failed: %s", e);
      return false;
    }
  }

  /** Close the client; later requests throw. */
  async aclose(): Promise<void> {
    this.closed = true;
  }
}
