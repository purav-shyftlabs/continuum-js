// The TaxPilot RAG API client shared by both dataset scripts (call_rag_api, _citations_to_context).
import { isPlainObject, pySlice, pyStr, pyStrip } from "@shyftlabs/continuum-core";
import { pyTruthy } from "../py.js";

const env: Record<string, string | undefined> = globalThis.process?.env ?? {};

/** Base URL of the RAG API (`TAXPILOT_API_URL`, default http://localhost:8000). */
export const RAG_API_URL: string = env.TAXPILOT_API_URL ?? "http://localhost:8000";
/** The streaming research endpoint. */
export const RAG_ENDPOINT: string = `${RAG_API_URL}/api/v1/research/query`;
/** Seconds per request. */
export const RAG_TIMEOUT = 60;
/** Delay between requests (seconds), to avoid rate limiting. */
export const RAG_DELAY_SECONDS = 1.5;
/** Optional bearer token (`TAXPILOT_API_TOKEN`); bypasses the anonymous query limit. */
export const API_TOKEN: string = env.TAXPILOT_API_TOKEN ?? "";

/** The answer text and the citations of the final `done` event. */
export interface RagResult {
  answer: string;
  citations: unknown[];
}

/** The `str.splitlines()` line boundaries (httpx's LineDecoder splits on them too). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: str.splitlines() splits on \x1c-\x1e.
export const SPLITLINES: RegExp = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

/** httpx `aiter_lines()`: split a text stream as `str.splitlines()` does (a \r may end a chunk). */
export async function* iterLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let buf = "";
  for await (const chunk of chunks) {
    buf += chunk;
    let m = SPLITLINES.exec(buf);
    while (m && !(m[0] === "\r" && m.index === buf.length - 1)) {
      yield buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      m = SPLITLINES.exec(buf);
    }
  }
  if (buf.endsWith("\r")) buf = buf.slice(0, -1);
  if (buf) yield buf;
}

/**
 * Read the SSE lines of a RAG response: `data:` lines with JSON events, `token` events append to
 * the answer and a `done` event carries the citations. Junk and non-JSON lines are skipped; an
 * event that is not a JSON object (or a non-string token) throws, as Python's `.get` does.
 */
export async function parseRagEvents(lines: AsyncIterable<string>): Promise<RagResult> {
  const tokens: string[] = [];
  let citations: unknown = [];
  for await (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const raw = pyStrip(line.slice("data:".length));
    if (!raw) continue;
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isPlainObject(event)) throw new TypeError("SSE event is not a JSON object");
    if (event.type === "token") {
      const content = Object.hasOwn(event, "content") ? event.content : "";
      if (typeof content !== "string") throw new TypeError("token content is not a string");
      tokens.push(content);
    } else if (event.type === "done") {
      citations = Object.hasOwn(event, "citations") ? event.citations : [];
    }
  }
  return { answer: tokens.join(""), citations: citations as unknown[] };
}

/**
 * POST the question to the RAG API and collect the streamed answer and citations. Any failure
 * (HTTP status, network, malformed event) prints a warning and returns an empty result.
 */
export async function callRagApi(
  question: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<RagResult> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (API_TOKEN) headers.Authorization = `Bearer ${API_TOKEN}`;
  try {
    // shortcut: httpx's timeout is per read; this one covers the whole request.
    const resp = await fetchFn(RAG_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({ question, force_research: true }),
      signal: AbortSignal.timeout(RAG_TIMEOUT * 1000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for url '${RAG_ENDPOINT}'`);
    const body = resp.body ?? new Response("").body;
    const text = (body as ReadableStream<Uint8Array>).pipeThrough(new TextDecoderStream());
    return await parseRagEvents(iterLines(text));
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : String(exc);
    console.log(`    [WARN] RAG API error for '${pySlice(question, 0, 60)}': ${msg}`);
    return { answer: "", citations: [] };
  }
}

/** Retrieved citations as EvalCase context strings: `[ref] title\ncontent`, empty ones dropped. */
export function _citationsToContext(citations: unknown[]): string[] {
  const chunks: string[] = [];
  for (const c of citations as Record<string, unknown>[]) {
    const ref = Object.hasOwn(c, "source_ref") ? c.source_ref : "";
    const sectionTitle = Object.hasOwn(c, "section_title") ? c.section_title : "";
    const content = pyTruthy(c.content) ? c.content : "";
    const header = pyStrip(`[${pyStr(ref)}] ${pyStr(sectionTitle)}`);
    chunks.push(pyStrip(`${header}\n${pyStr(content)}`));
  }
  return chunks.filter((ch) => ch);
}
