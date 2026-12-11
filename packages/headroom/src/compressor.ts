// Port of continuum/llm/headroom/compressor.py: pre-call compression orchestration.
//
// Owns the fail-open/fail-closed policy and per-run hash bookkeeping. One compressor is published
// per agent run into a ContextVar (see `useRunCompressorIfEnabled`), so `issuedHashes`, the
// anti-forgery boundary for the `continuum_headroom_retrieve` tool, is isolated per run: one agent
// cannot authorize a retrieve of another agent's cached originals from the shared sidecar store.
// The backend (the HTTP client) stays process-global and is shared by every run.
import {
  ContextVar,
  ContextVarTokenError,
  getLogger,
  pyDeepEqual,
  pyLen,
  pyRepr,
  pyStr,
  settings,
  type Token,
} from "@shyftlabs/continuum-core";
import { CompressionStats, HeadroomClient, type HeadroomMessage } from "./client.js";
import { LocalHeadroomClient } from "./local-client.js";
import { _logRoleEffect } from "./role-effect.js";

const logger = getLogger("continuum.llm.headroom.compressor");

/**
 * What `HeadroomCompressor` needs from a backend: satisfied by `HeadroomClient` (HTTP sidecar).
 * Selected by `settings.headroomMode` in {@link getHeadroomClient}.
 */
export interface HeadroomBackend {
  compress(
    messages: HeadroomMessage[],
    model: string | null | undefined,
  ): Promise<[HeadroomMessage[], CompressionStats, string[]]>;
  retrieve(hashValue: string, query?: string | null): Promise<string>;
  aclose(): Promise<void>;
}

// CCR retrieval markers embedded in compressed content, e.g.
//   "[2501 lines compressed to 7. Retrieve more: hash=7e443033ad1ff3f9ca0b8c49]"
// The /v1/compress `ccr_hashes` field is unreliable (empty even when markers are inserted), so the
// issued hashes are the union of the field and this scan.
const MARKER_HASH_RE = /hash=([0-9a-f]{24})/g;

/** Extract CCR marker hashes from message content (any content shape, via Python `str()`). */
export function _scanMarkerHashes(messages: readonly HeadroomMessage[]): Set<string> {
  const found = new Set<string>();
  for (const msg of messages) {
    const content = msg.content;
    if (isTruthy(content)) {
      for (const m of pyStr(content).matchAll(MARKER_HASH_RE)) found.add(m[1] as string);
    }
  }
  return found;
}

function isTruthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

/** The `resolveRetrieve` answer for a hash this run never issued. */
export function _unissuedRetrieveText(hashValue: string): string {
  return (
    `[continuum_headroom_retrieve: hash ${pyRepr(hashValue)} was not issued in this ` +
    "context. If the data came from a tool, re-run that tool instead.]"
  );
}

/**
 * Reserved internal tool the model calls to fetch originals of compressed content. Registered at
 * agent startup and intercepted in the tool loop, never dispatched to the tool service.
 */
export const RETRIEVE_TOOL_NAME = "continuum_headroom_retrieve";

/** The OpenAI tool definition of {@link RETRIEVE_TOOL_NAME} (byte-identical to Python's). */
export const RETRIEVE_TOOL: Record<string, unknown> = {
  type: "function",
  function: {
    name: RETRIEVE_TOOL_NAME,
    description:
      "Retrieve the original uncompressed content behind a compression " +
      "marker like '[... compressed ... Retrieve more: hash=abc123]'. " +
      "Call this only when the compressed view is insufficient to answer.",
    parameters: {
      type: "object",
      properties: {
        hash: { type: "string", description: "The hex hash from the compression marker" },
        query: {
          type: "string",
          description: "Optional: what you are looking for in the original",
        },
      },
      required: ["hash"],
    },
  },
};

/** Cumulative compression totals of a run (snake_case keys, as Python's dict). */
export interface RunTotals {
  calls: number;
  tokens_before: number;
  tokens_after: number;
  tokens_removed: number;
}

/**
 * Applies sidecar compression to an outgoing message list.
 *
 * The contract with the caller (the `LLMClient.chat()` seam) is rebind-not-mutate: `apply` returns
 * a new list from the sidecar's JSON round trip and never mutates the input.
 */
export class HeadroomCompressor {
  /** @internal */ readonly _client: HeadroomBackend;
  private readonly failOpen: boolean;
  /** @internal Hashes the sidecar issued for this run only: the retrieve authorization set. */
  readonly _issuedHashes: Set<string> = new Set();
  private _lastStats: CompressionStats | null = null;
  private _lastMessagesBefore: HeadroomMessage[] | null = null;
  private _lastMessagesAfter: HeadroomMessage[] | null = null;
  private cumTokensBefore = 0;
  private cumTokensAfter = 0;
  private cumCalls = 0;

  constructor(client: HeadroomBackend, failOpen = true) {
    this._client = client;
    this.failOpen = failOpen;
  }

  /** Hashes issued by the sidecar for this run (retrieve authorization). */
  get issuedHashes(): Set<string> {
    return this._issuedHashes;
  }

  /** Stats from the most recent successful compress call. */
  get lastStats(): CompressionStats | null {
    return this._lastStats;
  }

  /** Pre-compression message list from the most recent apply() call. */
  get lastMessagesBefore(): HeadroomMessage[] | null {
    return this._lastMessagesBefore;
  }

  /** Post-compression message list from the most recent apply() call. */
  get lastMessagesAfter(): HeadroomMessage[] | null {
    return this._lastMessagesAfter;
  }

  /** Cumulative compression totals since the last resetRunCounters(), summed over apply() calls. */
  get runTotals(): RunTotals {
    return {
      calls: this.cumCalls,
      tokens_before: this.cumTokensBefore,
      tokens_after: this.cumTokensAfter,
      tokens_removed: this.cumTokensBefore - this.cumTokensAfter,
    };
  }

  /** Zero the cumulative counters (call at the start of a run). */
  resetRunCounters(): void {
    this.cumTokensBefore = 0;
    this.cumTokensAfter = 0;
    this.cumCalls = 0;
  }

  /**
   * Compress `messages` via the backend.
   *
   * On backend error: fail-open returns the original list unchanged; fail-closed rethrows.
   */
  async apply(
    messages: HeadroomMessage[],
    model: string | null | undefined,
  ): Promise<HeadroomMessage[]> {
    this._lastMessagesBefore = messages;
    let compressed: HeadroomMessage[];
    let stats: CompressionStats;
    let ccrHashes: string[];
    try {
      [compressed, stats, ccrHashes] = await this._client.compress(messages, model);
    } catch (e) {
      if (this.failOpen) {
        logger.warning("Headroom compress failed (fail-open, forwarding uncompressed): %s", e);
        return messages;
      }
      logger.error("Headroom compress failed (fail-closed): %s", e);
      throw e;
    }

    this._lastStats = stats;
    this.cumTokensBefore += stats.tokensBefore;
    this.cumTokensAfter += stats.tokensAfter;
    this.cumCalls += 1;
    if (stats.tokensSaved > 0) {
      logger.info(
        "headroom: %d→%d tokens (%.0f%% saved, transforms=%s)",
        stats.tokensBefore,
        stats.tokensAfter,
        (1 - stats.compressionRatio) * 100,
        stats.transformsApplied,
      );
    }
    // Union of both hash sources: the response field alone is unreliable.
    const issued = new Set([...ccrHashes, ..._scanMarkerHashes(compressed)]);
    if (issued.size > 0) {
      for (const h of issued) this._issuedHashes.add(h);
      logger.info("headroom: CCR issued %d retrievable hash(es)", issued.size);
    }

    // Anti-doom-loop: never re-compress a continuum_headroom_retrieve result (the model asked for
    // the original because the compressed view was insufficient).
    compressed = HeadroomCompressor._restoreRetrieveResults(messages, compressed);
    this._lastMessagesAfter = compressed;
    void _logRoleEffect(messages, compressed, model);
    return compressed;
  }

  /** Restore the original content of retrieve-result tool messages, keyed by tool_call_id. */
  static _restoreRetrieveResults(
    original: readonly HeadroomMessage[],
    compressed: HeadroomMessage[],
  ): HeadroomMessage[] {
    const retrieveIds = new Set<unknown>();
    for (const m of original) {
      if (m.role !== "assistant") continue;
      for (const tc of (m.tool_calls || []) as { id?: unknown; function?: { name?: unknown } }[]) {
        if (tc.function?.name === RETRIEVE_TOOL_NAME) retrieveIds.add("id" in tc ? tc.id : "");
      }
    }
    if (retrieveIds.size === 0) return compressed;
    // Keyed by the stable id, not list index, so a sidecar reorder cannot misplace the restore.
    const originalsById = new Map<unknown, unknown>();
    for (const m of original) {
      if (m.role === "tool" && retrieveIds.has(m.tool_call_id)) {
        originalsById.set(m.tool_call_id, m.content ?? null);
      }
    }
    for (const cmsg of compressed) {
      const tcId = cmsg.tool_call_id;
      if (originalsById.has(tcId) && !pyDeepEqual(cmsg.content ?? null, originalsById.get(tcId))) {
        cmsg.content = originalsById.get(tcId);
        logger.debug("headroom: protected retrieve result tcid=%s", tcId);
      }
    }
    return compressed;
  }

  /**
   * Resolve a model-issued `continuum_headroom_retrieve` call. Never throws.
   *
   * SECURITY (anti-forgery, do not remove): the model chooses this hash and can hallucinate or
   * replay one from another context. Only hashes this compressor recorded as issued are served.
   */
  async resolveRetrieve(hashValue: string, query?: string | null): Promise<string> {
    if (!this._issuedHashes.has(hashValue)) {
      logger.warning("headroom: rejected un-issued retrieve hash %r", hashValue);
      return _unissuedRetrieveText(hashValue);
    }
    let content: string;
    try {
      content = await this._client.retrieve(hashValue, query);
    } catch (e) {
      logger.warning("headroom: retrieve failed for %s: %s", hashValue, e);
      return (
        "[continuum_headroom_retrieve: retrieval failed (content may have expired). " +
        "If the data came from a tool, re-run that tool instead.]"
      );
    }
    logger.info("headroom: retrieved original for hash %s (%d chars)", hashValue, pyLen(content));
    return content;
  }
}

// ── compressor scoping ────────────────────────────────────────────────────────
// The backend is the shareable resource (one per process). The per-run state (issuedHashes) must
// not be shared, so each agent run gets its own HeadroomCompressor wrapping the shared backend,
// published into a ContextVar. Outside a run (bare LLMClient.chat) calls use a process-global one.

let globalClient: HeadroomBackend | null = null;
let globalCompressor: HeadroomCompressor | null = null;

const runCompressor = new ContextVar<HeadroomCompressor | null>("headroom_run_compressor", {
  default: null,
});

/** No-op backend: passthrough compress, always-miss retrieve (local mode under fail-open). */
export class _NullBackend implements HeadroomBackend {
  async compress(
    messages: HeadroomMessage[],
    _model: string | null | undefined,
  ): Promise<[HeadroomMessage[], CompressionStats, string[]]> {
    return [messages, new CompressionStats(0, 0, 0, 1.0, []), []];
  }

  async retrieve(hashValue: string, _query?: string | null): Promise<string> {
    const err = new Error(`no backend available to retrieve hash ${pyRepr(hashValue)}`);
    err.name = "KeyError";
    throw err;
  }

  async aclose(): Promise<void> {}
}

/**
 * Process-global backend, selected by `settings.headroomMode`: `endpoint` → `HeadroomClient`
 * (sidecar); `local` (default) → `LocalHeadroomClient`, which has no JavaScript port and always
 * fails to construct: under fail-open the no-op backend is used (compression disabled), under
 * fail-closed the error is rethrown.
 */
export function getHeadroomClient(): HeadroomBackend {
  if (globalClient === null) {
    if (settings.headroomMode === "local") {
      try {
        logger.debug(
          "headroom: HEADROOM_KOMPRESS_LOCAL=%s and HEADROOM_KOMPRESS_EXECUTION_TIMEOUT_MS=%s are ignored (no in-process library)",
          settings.headroomKompressLocal,
          settings.headroomKompressExecutionTimeoutMs,
        );
        globalClient = new LocalHeadroomClient({
          timeout: settings.headroomTimeoutSeconds,
          kompressPrewarm: settings.headroomKompressLocal && settings.headroomEnabled,
          kompressExecutionTimeoutMs: settings.headroomKompressExecutionTimeoutMs,
        });
      } catch (e) {
        if (!settings.headroomFailOpen) throw e;
        logger.warning(
          "headroom: mode=local but backend unavailable (%s); compression DISABLED (fail-open). Set HEADROOM_MODE=endpoint to use a sidecar.",
          e,
        );
        globalClient = new _NullBackend();
      }
    } else {
      globalClient = new HeadroomClient({
        apiBase: settings.headroomApiBase,
        apiKey: settings.headroomApiKey,
        timeout: settings.headroomTimeoutSeconds,
      });
      logger.info("headroom: mode=endpoint (sidecar), api_base=%s", settings.headroomApiBase);
    }
  }
  return globalClient;
}

/** A fresh compressor for one agent run, wrapping the shared backend. */
export function newRunCompressor(): HeadroomCompressor {
  return new HeadroomCompressor(getHeadroomClient(), settings.headroomFailOpen);
}

/**
 * The active compressor: the per-run instance published for this async context if any, else a
 * process-global fallback (the most recently finished run's compressor, or a fresh one).
 */
export function getHeadroomCompressor(): HeadroomCompressor {
  const run = runCompressor.get();
  if (run !== null) return run;
  globalCompressor ??= newRunCompressor();
  return globalCompressor;
}

// A fresh per-run compressor to bind, or null when disabled, already bound (a nested handoff keeps
// the run's issued-hash set) or the bind failed (never throws, so a Headroom hiccup cannot skip the
// caller's policy-context teardown).
function bindableCompressor(): HeadroomCompressor | null {
  try {
    if (!settings.headroomEnabled || runCompressor.get() !== null) return null;
    return newRunCompressor();
  } catch (e) {
    logger.warning("headroom: per-run compressor bind failed (%s); using fallback", e);
    return null;
  }
}

/**
 * Publish a fresh per-run compressor for the rest of the current context if none is active.
 * Returns a token for {@link exitRunCompressor}, or null (disabled, nested, or bind failed).
 * Prefer {@link useRunCompressorIfEnabled}, which scopes the binding to a callback.
 */
export function enterRunCompressor(): Token<HeadroomCompressor | null> | null {
  const comp = bindableCompressor();
  return comp === null ? null : runCompressor.set(comp);
}

/**
 * Restore the previous compressor (no-op for a null token). Keeps the finished run's compressor as
 * the global fallback for post-run inspectors, and tolerates a token from another context.
 */
export function exitRunCompressor(token: Token<HeadroomCompressor | null> | null): void {
  if (token === null) return;
  const finished = runCompressor.get();
  if (finished !== null) globalCompressor = finished;
  try {
    runCompressor.reset(token);
  } catch (e) {
    if (!(e instanceof ContextVarTokenError)) throw e;
  }
}

/**
 * Run `fn` with a per-run compressor bound (nesting-safe); Python's
 * `with use_run_compressor_if_enabled():`. When `fn` returns a promise, the scope ends when it
 * settles. Async work started inside `fn` inherits the binding; sibling runs do not see it.
 */
export function useRunCompressorIfEnabled<R>(fn: () => R): R {
  const comp = bindableCompressor();
  if (comp === null) return fn();
  const finish = (): void => {
    globalCompressor = comp;
  };
  return runCompressor.run(comp, () => {
    let result: R;
    try {
      result = fn();
    } catch (e) {
      finish();
      throw e;
    }
    if (result instanceof Promise) return result.finally(finish) as R;
    finish();
    return result;
  });
}

/** Reset process-global state (tests, settings changes). A bound per-run compressor is kept. */
export function resetHeadroomCompressor(): void {
  globalCompressor = null;
  globalClient = null;
}
