import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalBody, cassette, cassetteMode, cassetteSlug } from "../../src/cassette.js";
import { mockFetch } from "../../src/fetch.js";

const dir = mkdtempSync(join(tmpdir(), "cassette-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = () => `suite/case-${n++}`;

const unit = fc.constantFrom(..."acdefghijklmnopqrstuvwxyz0123456789 _.:/{}é🙂");
const json = fc.jsonValue({ stringUnit: unit, maxDepth: 3 });
const exchange = fc.record({
  path: fc.stringMatching(/^\/v1\/[a-z]{1,10}$/),
  body: fc.record({
    model: fc.string({ unit, maxLength: 12 }),
    messages: fc.array(
      fc.record({ role: fc.constantFrom("user", "system"), content: fc.string({ unit }) }),
      { maxLength: 3 },
    ),
    extra: json,
  }),
  status: fc.constantFrom(200, 201, 400, 429, 500),
  response: fc.oneof(
    // body null means "no body" in the format, so a literal JSON null response is out of scope
    json.filter((v) => v !== null).map((body) => ({ body, sse: null })),
    fc.array(json, { minLength: 1, maxLength: 4 }).map((events) => ({
      body: null,
      sse: [...events.map((e) => `data: ${JSON.stringify(e)}`), "data: [DONE]"],
    })),
  ),
});
// Distinct requests, so the replay order does not decide which interaction answers.
const exchanges = fc.uniqueArray(exchange, {
  minLength: 1,
  maxLength: 5,
  selector: (e) => JSON.stringify([e.path, e.body.model, e.body.messages]),
});

type Ex = typeof exchange extends fc.Arbitrary<infer T> ? T : never;
const upstream = (exs: Ex[]) =>
  mockFetch(async (req) => {
    const body = await req.text();
    const ex = exs.find((e) => req.url.endsWith(e.path) && JSON.stringify(e.body) === body) as Ex;
    const sse = ex.response.sse !== null;
    const text = sse ? `${ex.response.sse?.join("\n\n")}\n\n` : JSON.stringify(ex.response.body);
    const type = sse ? "text/event-stream" : "application/json";
    return new Response(text, {
      status: ex.status,
      headers: { "content-type": type, "x-request-id": "r1" },
    });
  });
const post = (f: typeof fetch, e: Ex, body: unknown = e.body) =>
  f(`https://api.openai.com${e.path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer abcdefgh12345678" },
    body: JSON.stringify(body),
  });

describe("cassette", () => {
  it("replays what it recorded, in any order, each interaction once", async () => {
    await fc.assert(
      fc.asyncProperty(exchanges, fc.nat(), async (exs, seed) => {
        const name = fresh();
        const rec = cassette(name, { mode: "record", dir, fetch: upstream(exs) });
        const live = await Promise.all(exs.map(async (e) => (await post(rec, e)).text()));
        rec.save();

        const order = exs
          .map((_, i) => i)
          .sort((a, b) => ((a * 7919 + seed) % 31) - ((b * 7919 + seed) % 31));
        const play = cassette(name, { mode: "replay", dir });
        for (const i of order) {
          const res = await post(play, exs[i] as Ex);
          expect(res.status).toBe((exs[i] as Ex).status);
          expect(await res.text()).toBe(live[i]);
        }
        expect(play.unused()).toBe(0);
        await expect(post(play, exs[0] as Ex)).rejects.toThrow(/all \d+ used/);
      }),
      { numRuns: 25 },
    );
  });

  it("never writes auth headers, and ignores the volatile fields when matching", async () => {
    await fc.assert(
      fc.asyncProperty(exchange, fc.string({ unit }), async (e, volatile) => {
        const name = fresh();
        const rec = cassette(name, { mode: "record", dir, fetch: upstream([e]) });
        await post(rec, e);
        rec.save();
        const file = readFileSync(join(dir, `${name}.json`), "utf8");
        expect(file).not.toMatch(/authorization|abcdefgh12345678|x-request-id/i);

        const changed = {
          ...e.body,
          user: volatile,
          stream_options: { include_usage: true },
          metadata: { session_id: volatile, run_id: volatile },
        };
        const res = await post(cassette(name, { mode: "replay", dir }), e, changed);
        expect(res.status).toBe(e.status);
      }),
      { numRuns: 25 },
    );
  });

  it("fails with a body diff when a matched field differs", async () => {
    await fc.assert(
      fc.asyncProperty(exchange, fc.string({ unit, minLength: 1 }), async (e, suffix) => {
        const name = fresh();
        const rec = cassette(name, { mode: "record", dir, fetch: upstream([e]) });
        await post(rec, e);
        rec.save();
        const other = { ...e.body, model: `${e.body.model}${suffix}` };
        await expect(post(cassette(name, { mode: "replay", dir }), e, other)).rejects.toThrow(
          /no unused interaction[\s\S]*\$\.body\.model: expected/,
        );
      }),
      { numRuns: 25 },
    );
  });

  it("off passes every request straight to the real fetch", async () => {
    await fc.assert(
      fc.asyncProperty(exchange, async (e) => {
        const off = cassette(fresh(), { mode: "off", dir, fetch: upstream([e]) });
        expect((await post(off, e)).status).toBe(e.status);
        off.save();
        expect(off.cassette.interactions).toEqual([]);
      }),
      { numRuns: 10 },
    );
  });

  it("replay of a missing cassette throws", () => {
    expect(() => cassette(fresh(), { mode: "replay", dir })).toThrow(/cassette not found/);
  });
});

describe("cassetteMode", () => {
  it("reads CONTINUUM_CASSETTES case-insensitively, defaults to off, rejects anything else", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("replay", "record", "off"),
        fc.boolean(),
        fc.string(),
        (m, upper, junk) => {
          expect(cassetteMode({ CONTINUUM_CASSETTES: upper ? ` ${m.toUpperCase()} ` : m })).toBe(m);
          expect(cassetteMode({})).toBe("off");
          if (!["replay", "record", "off", ""].includes(junk.trim().toLowerCase()))
            expect(() => cassetteMode({ CONTINUUM_CASSETTES: junk })).toThrow(
              /CONTINUUM_CASSETTES/,
            );
        },
      ),
    );
  });
});

describe("cassetteSlug", () => {
  it("is lower-case ASCII words joined by single dashes, and idempotent", () => {
    fc.assert(
      fc.property(fc.string(), (id) => {
        const s = cassetteSlug(id);
        expect(s).toMatch(/^([a-z0-9]+(-[a-z0-9]+)*)?$/);
        expect(cassetteSlug(s)).toBe(s);
      }),
    );
  });
});

describe("canonicalBody", () => {
  it("drops exactly the volatile fields", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string({ unit }), json), json, (body, v) => {
        const withVolatile = {
          ...body,
          user: v,
          stream_options: v,
          metadata: { session_id: v, run_id: v },
        };
        const { user: _u, stream_options: _s, metadata: _m, ...rest } = body;
        expect(canonicalBody(withVolatile)).toEqual({ ...rest, metadata: {} });
      }),
    );
  });
});
