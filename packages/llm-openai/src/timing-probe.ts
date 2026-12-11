// Port of continuum/llm/timing_probe.py: client-side latency probe for LLM HTTP calls.
//
// Python installs httpx event hooks; here the probe is a wrapping `fetch` handed to the OpenAI SDK
// (spec 03 section 4.8). Enabled by CONTINUUM_TIMING_LOG=1. One JSON object per HTTP call is
// appended to CONTINUUM_TIMING_LOG_PATH (default `continuum-timing.jsonl`), keys sorted, in
// Python's json.dumps format: ts, turn_id, turn_meta, seq, host, path, status, request, client_ms,
// timing, routing, usage, request_id.
//
// `client_ms` is time to response HEADERS (the fetch promise resolves then), as in Python. The usage
// body is read from a clone after `client_ms` is captured, and the record is written without delaying
// the SDK. The probe never throws into the request path. Edge runtimes (no `node:fs`) never enable it.
import {
  ContextVar,
  env,
  getLogger,
  isPlainObject,
  pyIsoNow,
  pyJsonDumps,
  pyLen,
  pyRound,
  pyStrip,
} from "@shyftlabs/continuum-core";
import type { FetchLike } from "./openai-common.js";

const logger = getLogger("continuum.llm.timing_probe");

const ENV_ENABLED = "CONTINUUM_TIMING_LOG";
const ENV_PATH = "CONTINUUM_TIMING_LOG_PATH";
const DEFAULT_PATH = "continuum-timing.jsonl";
const TIMING_HEADER = "x-aura-timing";
const REQUEST_ID_HEADER = "x-request-id";
// The routing decision the gateway actually made (the request only carries what was asked for).
const ROUTER_HEADERS: Readonly<Record<string, string>> = {
  router_mode: "x-aura-router-mode",
  router_complexity: "x-aura-router-complexity",
  router_domain: "x-aura-router-domain",
  router_attempts: "x-aura-router-attempts",
  cache_status: "x-aura-cache-status",
};
// Bodies above this are not inspected: parsing a multi-MB request would distort the measurement.
const MAX_BODY_BYTES_TO_INSPECT = 1_000_000;

/** One turn: its id, meta and a shared seq box (child tasks share the counter; spec 03 section 4.8). */
interface Turn {
  id: string | null;
  meta: Record<string, unknown> | null;
  counter: { seq: number };
}
// Outside any turn, records carry turn_id=null and a process-wide seq.
const NO_TURN: Turn = { id: null, meta: null, counter: { seq: 0 } };
const turnVar = new ContextVar<Turn>("continuum_timing_turn", { default: NO_TURN });

type AppendFile = (path: string, data: string, encoding: "utf8") => void;

function appendFileFn(): AppendFile | null {
  try {
    const g = globalThis as {
      process?: { getBuiltinModule?: (id: string) => { appendFileSync?: AppendFile } | undefined };
    };
    return g.process?.getBuiltinModule?.("node:fs")?.appendFileSync ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether the probe should install itself. Read on every client construction rather than cached, so
 * a test or a REPL can toggle it. Always false where there is no file system (edge runtimes).
 */
export function isEnabled(): boolean {
  const on = ["1", "true", "yes"].includes(pyStrip(env(ENV_ENABLED) ?? "").toLowerCase());
  if (on && !appendFileFn()) {
    logger.debug("timing probe: no file system in this runtime; probe disabled");
    return false;
  }
  return on;
}

/** The JSONL file records are appended to. */
export function logPath(): string {
  return pyStrip(env(ENV_PATH) ?? "") || DEFAULT_PATH;
}

/**
 * Tag every LLM call made inside `fn` with `turnId`. `meta` is copied onto every record of the turn.
 * Nested turns cannot leak their id outward: the previous turn is restored when `fn` settles.
 */
export function timingTurn<R>(
  turnId: string,
  meta: Record<string, unknown> | null | undefined,
  fn: () => R,
): R {
  const copy = meta && Object.keys(meta).length > 0 ? { ...meta } : null;
  return turnVar.run({ id: turnId, meta: copy, counter: { seq: 0 } }, fn);
}

/** Text of a message, mirroring the gateway's own `contentToText`. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => isPlainObject(p) && p.type === "text")
      .map((p) => (p as Record<string, unknown>).text ?? "")
      .filter((x) => x)
      .join("\n");
  }
  return "";
}

/** Shape of the outgoing request: enough to explain a skipped gateway classification. */
export function describeRequest(body: unknown): Record<string, unknown> | null {
  try {
    if (typeof body !== "string" || !body || body.length > MAX_BODY_BYTES_TO_INSPECT) return null;
    if (new TextEncoder().encode(body).length > MAX_BODY_BYTES_TO_INSPECT) return null;
    const parsed: unknown = JSON.parse(body);
    if (!isPlainObject(parsed)) return null;
    const messages = parsed.messages;
    if (!Array.isArray(messages)) return null;
    let lastUser = "";
    for (const m of [...messages].reverse()) {
      if (isPlainObject(m) && m.role === "user") {
        lastUser = contentText(m.content);
        break;
      }
    }
    const metadata = parsed.metadata;
    const stripped = pyStrip(lastUser);
    return {
      model: parsed.model ?? null,
      n_messages: messages.length,
      roles: messages.filter(isPlainObject).map((m) => m.role ?? null),
      last_user_chars: pyLen(stripped),
      has_user_text: stripped.length > 0,
      declared_complexity: isPlainObject(metadata) ? (metadata.complexity ?? null) : null,
    };
  } catch {
    return null;
  }
}

/** Python `isinstance(v, int)`: bool counts (it subclasses int). JS cannot tell 5.0 from 5. */
const isPyInt = (v: unknown): boolean => typeof v === "boolean" || Number.isInteger(v);

/** The gateway's timing header, keeping only numeric phases (unfiltered by name on purpose). */
export function parseTiming(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  return Object.fromEntries(
    Object.entries(parsed).filter(([, v]) => typeof v === "number" || typeof v === "boolean"),
  );
}

/** Token usage including the reasoning count, from a parsed JSON body; null when none is present. */
export function parseUsage(body: unknown): Record<string, unknown> | null {
  if (!isPlainObject(body)) return null;
  const u = isPlainObject(body.usage) ? body.usage : {};
  const details = isPlainObject(u.completion_tokens_details) ? u.completion_tokens_details : {};
  const out = Object.fromEntries(
    (
      [
        ["prompt_tokens", u.prompt_tokens],
        ["completion_tokens", u.completion_tokens],
        ["reasoning_tokens", details.reasoning_tokens],
      ] as const
    ).filter(([, v]) => isPyInt(v)),
  );
  return Object.keys(out).length > 0 ? out : null;
}

/** The gateway's routing decision, or null on a direct-to-provider call. */
export function parseRouting(headers: Headers): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [name, header] of Object.entries(ROUTER_HEADERS)) {
    const v = headers.get(header);
    if (v !== null) out[name] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function write(record: Record<string, unknown>): void {
  const append = appendFileFn();
  if (!append) return;
  append(logPath(), `${pyJsonDumps(record, { sortKeys: true })}\n`, "utf8");
}

function urlOf(input: string | URL | Request): URL | null {
  try {
    return new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
  } catch {
    return null;
  }
}

/** Build and append one record. Never throws. */
async function record(
  input: string | URL | Request,
  init: RequestInit | undefined,
  response: Response,
  clientMs: number,
  turn: Turn,
  seq: number,
  body: Promise<unknown> | null,
): Promise<void> {
  try {
    let usage: Record<string, unknown> | null = null;
    if (body) {
      try {
        usage = parseUsage(await body);
      } catch {
        usage = null;
      }
    }
    const url = urlOf(input);
    write({
      ts: pyIsoNow(),
      turn_id: turn.id,
      turn_meta: turn.meta,
      seq,
      host: url ? url.hostname.replace(/^\[|\]$/g, "") : null,
      path: url ? url.pathname : null,
      status: response.status,
      request: describeRequest(init?.body),
      client_ms: clientMs,
      timing: parseTiming(response.headers.get(TIMING_HEADER)),
      routing: parseRouting(response.headers),
      usage,
      request_id: response.headers.get(REQUEST_ID_HEADER),
    });
  } catch (e) {
    logger.debug("timing probe: failed to record a response", e);
  }
}

/** Every pending record write (tests await them). */
const pending = new Set<Promise<void>>();

/** @internal Wait for every record started so far to be written (tests). */
export async function __flushTimingProbeForTests(): Promise<void> {
  await Promise.all([...pending]);
}

/** Wrap `baseFetch` with the probe. */
export function probeFetch(baseFetch: FetchLike): FetchLike {
  return async (input, init) => {
    const start = performance.now();
    const response = await baseFetch(input, init);
    try {
      const clientMs = pyRound(performance.now() - start, 3); // before any body read
      const turn = turnVar.get();
      turn.counter.seq += 1;
      // A streaming body belongs to the SDK; reading it here would consume the stream.
      const streaming = (response.headers.get("content-type") ?? "").includes("text/event-stream");
      const body = streaming ? null : response.clone().json();
      body?.catch(() => undefined);
      const p = record(input, init, response, clientMs, turn, turn.counter.seq, body);
      pending.add(p);
      void p.finally(() => pending.delete(p));
    } catch (e) {
      logger.debug("timing probe: failed to stamp a request", e);
    }
    return response;
  };
}

/**
 * A fetch with the probe attached, or null when the probe is disabled (Python
 * `build_async_http_client`; the sync variant is dropped). Wraps `baseFetch`, else the global fetch.
 */
export function buildProbeFetch(baseFetch?: FetchLike): FetchLike | null {
  if (!isEnabled()) return null;
  return probeFetch(baseFetch ?? ((input, init) => globalThis.fetch(input, init)));
}
