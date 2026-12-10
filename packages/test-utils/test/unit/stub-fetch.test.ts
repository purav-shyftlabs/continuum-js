import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mockFetch } from "../../src/fetch.js";
import { stub } from "../../src/stub.js";

describe("stub", () => {
  it("returns the given partial unchanged, typed as T", () => {
    fc.assert(
      fc.property(fc.object(), (partial) => {
        expect(stub<{ a(): number }>(partial as never)).toBe(partial);
      }),
    );
  });
});

describe("mockFetch", () => {
  it("routes each request to the handler and returns its response", async () => {
    const req = fc.record({
      method: fc.constantFrom("GET", "POST", "PUT", "DELETE"),
      path: fc.webPath(),
      body: fc.string(),
      status: fc.integer({ min: 200, max: 599 }).filter((s) => ![204, 205, 304].includes(s)),
    });
    await fc.assert(
      fc.asyncProperty(req, async ({ method, path, body, status }) => {
        const seen: Request[] = [];
        const f = mockFetch(async (r) => {
          seen.push(r);
          return new Response(method === "GET" ? "ok" : await r.text(), { status });
        });
        const res = await f(
          `http://test.local${path}`,
          method === "GET" ? { method } : { method, body },
        );
        expect(seen).toHaveLength(1);
        expect(seen[0]!.method).toBe(method);
        expect(res.status).toBe(status);
        expect(await res.text()).toBe(method === "GET" ? "ok" : body);
      }),
    );
  });
});
