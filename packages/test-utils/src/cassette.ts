// Shared LLM cassettes (spec 08 section 3.5). `cassette(name)` returns a `fetch` for the provider
// SDK constructors (`new OpenAI({ fetch })`, a provider's `fetch` option). Replay serves recorded
// interactions offline; record wraps the real fetch and writes a scrubbed cassette on `save()`;
// off passes straight through (live). The Python suite (tests/_cassettes.py) reads and writes the
// same files, so a TS request that does not canonicalise to the recorded body is a translation bug
// and fails with a body diff.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "@shyftlabs/continuum-core";
import { scrubHeaders, scrubValue } from "./cassette-scrubber.js";

/** The cassette format tag. */
export const CASSETTE_SCHEMA = "continuum-cassette/1";
/** Fields compared when an interaction does not say (spec example). */
export const DEFAULT_MATCH_ON: readonly string[] = [
  "method",
  "url",
  "body.model",
  "body.messages",
  "body.tools",
];
/** `conformance/cassettes` in this repo. */
export const CASSETTE_DIR: string = fileURLToPath(
  new URL("../../../conformance/cassettes", import.meta.url),
);

/** `CONTINUUM_CASSETTES`: replay (CI), record (nightly, live) or off (default: live, nothing saved). */
export type CassetteMode = "replay" | "record" | "off";

/** A fetch the provider SDKs accept. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** One recorded request. */
export interface CassetteRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** One recorded response: a JSON `body` or the SSE events (`sse`), the other null. */
export interface CassetteResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  sse: string[] | null;
}

/** One request/response pair. */
export interface CassetteInteraction {
  provider: string;
  request: CassetteRequest;
  match?: { on: string[] };
  response: CassetteResponse;
}

/** A cassette file. `call` (optional) holds the test's own inputs and expected results. */
export interface Cassette {
  schema: typeof CASSETTE_SCHEMA;
  recorded_with: { sdk: string; version: string; at: string; synthetic?: boolean; note?: string };
  interactions: CassetteInteraction[];
  call?: unknown;
}

/** Options for {@link cassette}. */
export interface CassetteOptions {
  /** Default: `CONTINUUM_CASSETTES`, else off. */
  mode?: CassetteMode;
  /** Default: {@link CASSETTE_DIR}. */
  dir?: string;
  /** The real fetch for record/off (default: the global fetch). */
  fetch?: FetchLike;
}

/** A fetch backed by a cassette. */
export interface CassetteFetch extends FetchLike {
  readonly mode: CassetteMode;
  readonly cassette: Cassette;
  /** Record mode: write the scrubbed cassette. No-op otherwise. */
  save(): void;
  /** Interactions not served yet (replay). */
  unused(): number;
}

/** The mode from `CONTINUUM_CASSETTES` (unset: off). */
export function cassetteMode(env: Record<string, string | undefined> = process.env): CassetteMode {
  const v = (env.CONTINUUM_CASSETTES ?? "").trim().toLowerCase() || "off";
  if (v === "replay" || v === "record" || v === "off") return v;
  throw new Error(`CONTINUUM_CASSETTES must be replay, record or off, got ${JSON.stringify(v)}`);
}

/** The file slug of a test node id (ASCII only, so Python's slug is identical). */
export function cassetteSlug(nodeId: string): string {
  return nodeId
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

/** Body with the volatile fields removed (and secrets scrubbed, as at record time). */
export function canonicalBody(body: unknown): unknown {
  const out = scrubValue(body);
  if (out === null || typeof out !== "object" || Array.isArray(out)) return out;
  const o = out as Record<string, unknown>;
  delete o.user;
  delete o.stream_options;
  const meta = o.metadata;
  if (meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
    delete (meta as Record<string, unknown>).session_id;
    delete (meta as Record<string, unknown>).run_id;
  }
  return o;
}

/** JSON with sorted keys: equal values give equal strings. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

function valueAt(req: CassetteRequest, path: string): unknown {
  const [head, ...rest] = path.split(".");
  let v: unknown =
    head === "body"
      ? canonicalBody(req.body)
      : head === "method"
        ? req.method.toUpperCase()
        : req.url;
  for (const key of rest) v = v !== null && typeof v === "object" ? (v as never)[key] : undefined;
  return v;
}

function matches(i: CassetteInteraction, req: CassetteRequest): boolean {
  return (i.match?.on ?? DEFAULT_MATCH_ON).every(
    (p) => canonicalJson(valueAt(i.request, p)) === canonicalJson(valueAt(req, p)),
  );
}

/** Paths where two JSON values differ, with both sides (for the mismatch report). */
export function jsonDiff(expected: unknown, actual: unknown, path = "$"): string[] {
  const isObj = (v: unknown) => v !== null && typeof v === "object";
  if (isObj(expected) && isObj(actual) && Array.isArray(expected) === Array.isArray(actual)) {
    const keys = new Set([...Object.keys(expected as object), ...Object.keys(actual as object)]);
    return [...keys].flatMap((k) =>
      jsonDiff((expected as never)[k], (actual as never)[k], `${path}.${k}`),
    );
  }
  if (canonicalJson(expected) === canonicalJson(actual)) return [];
  return [`${path}: expected ${canonicalJson(expected)}, got ${canonicalJson(actual)}`];
}

function parseBody(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The provider label for a request URL. */
export function providerFor(url: string): string {
  const host = new URL(url).hostname;
  if (host.endsWith("openai.com") || host.endsWith("openai.azure.com")) return "openai";
  if (host.endsWith("anthropic.com")) return "anthropic";
  if (host.endsWith("googleapis.com")) return "gemini";
  if (host.endsWith("openrouter.ai")) return "openrouter";
  return "gateway";
}

function toResponse(r: CassetteResponse): Response {
  const headers = new Headers(r.headers);
  if (r.sse) {
    if (!headers.has("content-type")) headers.set("content-type", "text/event-stream");
    return new Response(`${r.sse.join("\n\n")}\n\n`, { status: r.status, headers });
  }
  if (r.body === null) return new Response(null, { status: r.status, headers });
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  // A JSON response's body is parsed JSON (even a bare string); anything else is kept as text.
  const isJson = /json/i.test(headers.get("content-type") ?? "");
  const text = typeof r.body === "string" && !isJson ? r.body : JSON.stringify(r.body);
  return new Response(text, { status: r.status, headers });
}

async function readRequest(req: Request): Promise<CassetteRequest> {
  return {
    method: req.method.toUpperCase(),
    url: req.url,
    headers: Object.fromEntries(req.headers),
    body: parseBody(await req.clone().text()),
  };
}

/**
 * A fetch backed by the cassette `<dir>/<name>.json` (`name` is `<suite>/<test-node-slug>`).
 * Replay throws when the file is missing or no unused interaction matches; the error carries the
 * body diff against the nearest recorded request.
 */
export function cassette(name: string, options: CassetteOptions = {}): CassetteFetch {
  const mode = options.mode ?? cassetteMode();
  const file = join(options.dir ?? CASSETTE_DIR, `${name}.json`);
  const real: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let data: Cassette;
  if (mode === "replay") {
    if (!existsSync(file)) throw new Error(`cassette not found: ${file} (record it first)`);
    data = JSON.parse(readFileSync(file, "utf8")) as Cassette;
    if (data.schema !== CASSETTE_SCHEMA)
      throw new Error(`${file}: not a ${CASSETTE_SCHEMA} cassette`);
  } else {
    data = {
      schema: CASSETTE_SCHEMA,
      recorded_with: { sdk: "ts", version: VERSION, at: new Date().toISOString() },
      interactions: [],
    };
  }
  const used = new Set<number>();

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (mode === "off") return real(req);
    const seen = await readRequest(req);
    if (mode === "replay") {
      const idx = data.interactions.findIndex((it, i) => !used.has(i) && matches(it, seen));
      if (idx < 0) throw new Error(mismatch(file, data, used, seen));
      used.add(idx);
      return toResponse((data.interactions[idx] as CassetteInteraction).response);
    }
    const res = await real(req);
    const text = await res.text();
    const sse = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    data.interactions.push({
      provider: providerFor(seen.url),
      request: seen,
      match: { on: [...DEFAULT_MATCH_ON] },
      response: {
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: sse ? null : parseBody(text),
        sse: sse ? text.split(/\r?\n\r?\n/).filter((e) => e.trim() !== "") : null,
      },
    });
    return new Response(text, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };

  return Object.assign(fetchImpl, {
    mode,
    cassette: data,
    save(): void {
      if (mode !== "record") return;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(scrubCassette(data), null, 2)}\n`);
    },
    unused: () => data.interactions.length - used.size,
  });
}

/** The cassette with headers allow-listed and every secret-looking string redacted. */
export function scrubCassette(c: Cassette): Cassette {
  return scrubValue({
    ...c,
    interactions: c.interactions.map((i) => ({
      ...i,
      request: { ...i.request, headers: scrubHeaders(i.request.headers) },
      response: { ...i.response, headers: scrubHeaders(i.response.headers) },
    })),
  });
}

function mismatch(file: string, data: Cassette, used: Set<number>, seen: CassetteRequest): string {
  const free = data.interactions.filter((_, i) => !used.has(i));
  const near =
    free.find((i) => i.request.method === seen.method && i.request.url === seen.url) ?? free[0];
  const head = `no unused interaction in ${file} matches ${seen.method} ${seen.url}`;
  if (!near) return `${head} (all ${data.interactions.length} used)`;
  const diff = jsonDiff(
    { method: near.request.method, url: near.request.url, body: canonicalBody(near.request.body) },
    { method: seen.method, url: seen.url, body: canonicalBody(seen.body) },
  );
  return `${head}; diff against the nearest recorded request:\n  ${diff.join("\n  ")}`;
}
