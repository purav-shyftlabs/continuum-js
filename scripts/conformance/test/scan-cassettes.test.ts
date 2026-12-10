import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { scanPaths, scanText } from "../scan-cassettes.ts";

// Clean text: free characters plus words such as "ask-user", "desk-", "risk-assessment" in which
// "sk-" follows a letter. No upper case and no "b", so neither "AIza" nor "Bearer" can be spelled.
const unit = fc.constantFrom(..."acdefghijklmnopqrstuvwxyz0123456789 _.:/{}");
const word = fc
  .tuple(fc.constantFrom("a", "de", "ri", "ta", "whi"), fc.stringMatching(/^[ac-z0-9_-]{8,20}$/))
  .map(([head, tail]) => `${head}sk-${tail}`);
const safe = fc.array(fc.oneof(fc.string({ unit }), word)).map((parts) => parts.join(" "));
const safeJson = fc.jsonValue({ stringUnit: unit });

const cassette = (body: unknown, headers: Record<string, string> = {}) =>
  JSON.stringify({
    schema: "continuum-cassette/1",
    recorded_with: { sdk: "python", version: "2.1.0", at: "2026-01-01T00:00:00+00:00" },
    interactions: [
      {
        provider: "openai",
        request: {
          method: "POST",
          url: "https://api.openai.com/v1/chat/completions",
          headers,
          body,
        },
        match: { on: ["method", "url"] },
        response: { status: 200, headers: {}, body: null, sse: null },
      },
    ],
  });

const secret = fc.oneof(
  fc.stringMatching(/^sk-[A-Za-z0-9_-]{20,40}$/),
  fc.stringMatching(/^sk-ant-[A-Za-z0-9_-]{20,40}$/),
  fc.stringMatching(/^AIza[0-9A-Za-z_-]{35}$/),
  fc.stringMatching(/^Bearer [A-Za-z0-9._~+/=-]{16,40}$/),
);

it("finds a secret wherever it sits in a cassette, and never echoes it", () => {
  fc.assert(
    fc.property(safe, secret, safe, (before, s, after) => {
      const findings = scanText(
        cassette({ messages: [{ role: "user", content: `${before} ${s} ${after}` }] }),
      );
      expect(findings.length).toBeGreaterThan(0);
      for (const f of findings) expect(f.excerpt).not.toContain(s.slice(8));
    }),
  );
});

it("passes scrubbed cassettes", () => {
  fc.assert(
    fc.property(safeJson, (body) => {
      expect(scanText(cassette(body, { "content-type": "application/json" }))).toEqual([]);
    }),
  );
});

it("does not mistake words containing sk- for keys", () => {
  fc.assert(
    fc.property(fc.array(safe), (tools) => {
      const body = { tools: tools.map((name) => ({ name, description: name })) };
      expect(scanText(cassette(body))).toEqual([]);
    }),
  );
});

it("flags auth headers in any case", () => {
  const header = fc
    .constantFrom("authorization", "cookie", "x-api-key", "anthropic-version", "api-key")
    .chain((h) => fc.boolean().map((up) => (up ? h.toUpperCase() : h)));
  fc.assert(
    fc.property(header, safe, (h, v) => {
      expect(scanText(cassette({}, { [h]: v })).map((f) => f.rule)).toContain("auth-header");
    }),
  );
});

it("scans every .json file under a directory", () => {
  fc.assert(
    fc.property(fc.array(fc.option(secret, { nil: undefined }), { maxLength: 5 }), (secrets) => {
      const dir = mkdtempSync(join(tmpdir(), "cassettes-"));
      try {
        secrets.forEach((s, i) => {
          writeFileSync(join(dir, `c${i}.json`), cassette({ content: s ?? "clean" }));
        });
        const dirty = new Set(scanPaths([dir]).map((f) => f.file));
        expect(dirty.size).toBe(secrets.filter((s) => s !== undefined).length);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
    { numRuns: 20 },
  );
});
