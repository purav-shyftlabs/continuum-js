import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CASSETTE_DIR,
  type Cassette,
  scrubCassette,
} from "../../../packages/test-utils/src/cassette.ts";
import { scanPaths, scanText } from "../scan-cassettes.ts";

const unit = fc.constantFrom(..."acdefghijklmnopqrstuvwxyz0123456789 _.:/{}");
const secret = fc.oneof(
  fc.stringMatching(/^sk-[A-Za-z0-9_-]{8,40}$/),
  fc.stringMatching(/^sk-ant-[A-Za-z0-9_-]{8,40}$/),
  fc.stringMatching(/^AIza[0-9A-Za-z_-]{20,40}$/),
  fc.stringMatching(/^Bearer\s{1,3}[A-Za-z0-9._~+/=-]{8,40}$/),
);
const text = fc.array(fc.oneof(fc.string({ unit }), secret)).map((p) => p.join(" "));
const headers = fc.dictionary(
  fc.constantFrom(
    "Authorization",
    "x-api-key",
    "api-key",
    "Cookie",
    "anthropic-version",
    "content-type",
    "x-stainless-os",
  ),
  text,
);

describe("record-time scrubber vs the CI scanner", () => {
  it("a scrubbed cassette always scans clean", () => {
    fc.assert(
      fc.property(
        text,
        text,
        headers,
        headers,
        fc.jsonValue({ stringUnit: unit }),
        (url, content, reqH, resH, extra) => {
          const c: Cassette = {
            schema: "continuum-cassette/1",
            recorded_with: { sdk: "ts", version: "2.1.0", at: "2026-01-01T00:00:00Z" },
            interactions: [
              {
                provider: "openai",
                request: {
                  method: "POST",
                  url: `https://x.test/${url}`,
                  headers: reqH,
                  body: { messages: [{ content }], extra },
                },
                response: {
                  status: 200,
                  headers: resH,
                  body: { content, [content]: extra },
                  sse: [`data: ${content}`],
                },
              },
            ],
          };
          expect(scanText(JSON.stringify(scrubCassette(c), null, 2))).toEqual([]);
        },
      ),
    );
  });

  it("every committed cassette scans clean", () => {
    expect(scanPaths([CASSETTE_DIR])).toEqual([]);
  });
});

describe("upstream patch", () => {
  it("tests-_cassettes.patch adds exactly conformance/cassettes/python/_cassettes.py", () => {
    const py = join(CASSETTE_DIR, "python");
    const patch = readFileSync(join(py, "tests-_cassettes.patch"), "utf8");
    const added = patch
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => `${l.slice(1)}\n`)
      .join("");
    expect(added).toBe(readFileSync(join(py, "_cassettes.py"), "utf8"));
  });

  it("every provider cassette names a provider and is in the continuum-cassette/1 shape", () => {
    const dir = join(CASSETTE_DIR, "providers");
    for (const f of readdirSync(dir)) {
      const c = JSON.parse(readFileSync(join(dir, f), "utf8")) as Cassette;
      expect(c.schema).toBe("continuum-cassette/1");
      expect(c.interactions.length).toBeGreaterThan(0);
      for (const i of c.interactions) {
        expect([
          "openai",
          "anthropic",
          "gemini",
          "gateway",
          "jev",
          "openrouter",
          "headroom",
        ]).toContain(i.provider);
        expect(Object.keys(i.request.headers)).toEqual(["content-type"]);
        expect((i.response.body === null) !== (i.response.sse === null)).toBe(true);
      }
    }
  });
});
