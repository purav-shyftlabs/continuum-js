// TS-only: the timing probe has no Python tests (spec 03 section 5.3). Its parsers are checked against
// Python in conformance/fixtures/llm-openai; this covers the fetch wrapper and the JSONL sink.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pyJsonDumps, pyStrip } from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { mockFetch } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAIProvider, timingProbe } from "../../src/index.js";

const {
  __flushTimingProbeForTests: flush,
  buildProbeFetch,
  isEnabled,
  probeFetch,
  timingTurn,
} = timingProbe;

const KEYS = [
  "client_ms",
  "host",
  "path",
  "request",
  "request_id",
  "routing",
  "seq",
  "status",
  "timing",
  "ts",
  "turn_id",
  "turn_meta",
  "usage",
];
let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "timing-probe-"));
  path = join(dir, "t.jsonl");
  vi.stubEnv("CONTINUUM_TIMING_LOG", "1");
  vi.stubEnv("CONTINUUM_TIMING_LOG_PATH", path);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const lines = (): Record<string, unknown>[] =>
  readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
  });
}

const post = (f: typeof fetch, body: string) =>
  f("https://gw.test/v1/chat/completions", { method: "POST", body });

describe("timing probe", () => {
  it("is enabled exactly for 1/true/yes after strip and lowercase", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom("1", " TRUE ", "Yes", "on", "0", "", "true\n"),
          fc.string({ maxLength: 6 }),
        ),
        (value) => {
          vi.stubEnv("CONTINUUM_TIMING_LOG", value);
          const expected = ["1", "true", "yes"].includes(pyStrip(value).toLowerCase());
          expect(isEnabled()).toBe(expected);
          expect(buildProbeFetch(mockFetch(() => new Response())) !== null).toBe(expected);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("writes one sorted-key Python-JSON record per call, in seq order within a turn", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({ prompt: fc.nat(), completion: fc.nat(), user: fc.string({ maxLength: 20 }) }),
          { minLength: 1, maxLength: 5 },
        ),
        fc.string({ minLength: 1, maxLength: 10 }),
        async (calls, turnId) => {
          rmSync(path, { force: true });
          let i = 0;
          const f = probeFetch(
            mockFetch(() => {
              const c = calls[i++] as (typeof calls)[number];
              return jsonResponse(
                { usage: { prompt_tokens: c.prompt, completion_tokens: c.completion } },
                {
                  "x-aura-timing": '{"total_ms": 12.5, "label": "x"}',
                  "x-request-id": `req-${i}`,
                  "x-aura-router-mode": "modest",
                },
              );
            }),
          );
          await timingTurn(turnId, { q: "meta" }, async () => {
            for (const c of calls) {
              const res = await post(
                f,
                JSON.stringify({
                  model: "auto/mid",
                  messages: [{ role: "user", content: c.user }],
                }),
              );
              expect(await res.json()).toHaveProperty("usage"); // the SDK still gets the body
            }
          });
          await flush();
          const raw = readFileSync(path, "utf8").trimEnd().split("\n");
          expect(raw).toHaveLength(calls.length);
          raw.forEach((line, n) => {
            const rec = JSON.parse(line) as Record<string, unknown>;
            expect(line).toBe(pyJsonDumps(rec, { sortKeys: true }));
            expect(Object.keys(rec)).toEqual(KEYS);
            const c = calls[n] as (typeof calls)[number];
            expect(rec).toMatchObject({
              seq: n + 1,
              turn_id: turnId,
              turn_meta: { q: "meta" },
              host: "gw.test",
              path: "/v1/chat/completions",
              status: 200,
              timing: { total_ms: 12.5 },
              routing: { router_mode: "modest" },
              usage: { prompt_tokens: c.prompt, completion_tokens: c.completion },
              request_id: `req-${n + 1}`,
            });
            expect(rec.request).toMatchObject({
              model: "auto/mid",
              n_messages: 1,
              roles: ["user"],
            });
            expect(rec.client_ms).toBeGreaterThanOrEqual(0);
          });
        },
      ),
      { numRuns: 15 },
    );
  });

  it("skips usage on a streaming response and leaves the stream to the caller", async () => {
    const f = probeFetch(
      mockFetch(
        () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }),
      ),
    );
    const res = await post(f, "{}");
    expect(await res.text()).toBe("data: {}\n\n");
    await flush();
    expect(lines()[0]?.usage).toBeNull();
  });

  it("records request: null for a body over 1,000,000 bytes", async () => {
    const f = probeFetch(mockFetch(() => jsonResponse({})));
    // Multi-byte characters: over the limit in UTF-8 bytes while under it in UTF-16 units.
    const big = JSON.stringify({ messages: [{ role: "user", content: "é".repeat(500_000) }] });
    expect(big.length).toBeLessThan(1_000_000);
    await post(f, big);
    await post(f, JSON.stringify({ messages: [] }));
    await flush();
    expect(lines().map((l) => l.request)).toEqual([
      null,
      expect.objectContaining({ n_messages: 0 }),
    ]);
  });

  it("never throws into the request path (unwritable log path, broken body)", async () => {
    vi.stubEnv("CONTINUUM_TIMING_LOG_PATH", dir); // a directory: the append fails
    const f = probeFetch(mockFetch(() => new Response("not json", { status: 500 })));
    const res = await post(f, "{not json");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("not json");
    await flush();
  });

  it("restores the outer turn after a nested one and isolates concurrent turns", async () => {
    const f = probeFetch(mockFetch(() => jsonResponse({})));
    await timingTurn("outer", null, async () => {
      await post(f, "{}");
      await timingTurn("inner", null, () => post(f, "{}"));
      await post(f, "{}");
    });
    await Promise.all(
      ["a", "b"].map((t) =>
        timingTurn(t, null, async () => {
          for (let k = 0; k < 3; k++) await post(f, "{}");
        }),
      ),
    );
    await flush();
    const recs = lines().map((l) => [l.turn_id, l.seq]);
    expect(recs.slice(0, 3)).toEqual([
      ["outer", 1],
      ["inner", 1],
      ["outer", 2],
    ]);
    for (const t of ["a", "b"])
      expect(recs.filter(([id]) => id === t).map(([, s]) => s)).toEqual([1, 2, 3]);
  });

  it("is installed on OpenAIProvider's SDK client when enabled", async () => {
    const provider = new OpenAIProvider({
      apiKey: "k",
      maxRetries: 0,
      fetch: mockFetch(() =>
        jsonResponse({
          id: "c",
          model: "gpt-4o",
          choices: [
            { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
          ],
          usage: {
            prompt_tokens: 3,
            completion_tokens: 1,
            total_tokens: 4,
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        }),
      ),
    });
    const resp = await provider.acomplete(
      [{ role: "user", content: "q" }],
      new LLMConfig({ model: "gpt-4o" }),
    );
    expect(resp.content).toBe("hi");
    await flush();
    expect(lines()[0]).toMatchObject({
      host: "api.openai.com",
      usage: { prompt_tokens: 3, completion_tokens: 1, reasoning_tokens: 0 },
    });
  });
});
