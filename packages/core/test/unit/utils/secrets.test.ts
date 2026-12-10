// New tests (spec 03 section 5.3): masking, circular references, max depth, lists.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  isSensitiveKey,
  maskValue,
  pyLen,
  pyRegExp,
  pySlice,
  redactDict,
  redactSensitiveValues,
  SENSITIVE_VALUE_PATTERNS,
} from "../../../src/index.js";

const SENSITIVE = [
  "api_key",
  "API-KEY",
  "secret",
  "token",
  "password",
  "auth",
  "credential",
  "bearer",
  "access_key",
  "private-key",
  "session_secret",
];
const sensitiveKey = fc
  .tuple(fc.string(), fc.constantFrom(...SENSITIVE), fc.string())
  .map(([a, k, b]) => a + k + b);
const plainKey = fc.stringMatching(/^[xyz0-9_]{1,10}$/);

describe("utils.secrets", () => {
  it("maskValue keeps only the last N code points", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), fc.integer({ min: 1, max: 8 }), (v, n) => {
        const m = maskValue(v, n);
        expect(m).toBe(pyLen(v) <= n ? "****" : `****${pySlice(v, -n)}`);
      }),
    );
  });

  it("Python's dotless/dotted i matches 'i' under (?i), as in Python", () => {
    expect(isSensitiveKey("credentıal")).toBe(true);
    expect(isSensitiveKey("APİ_KEY")).toBe(true);
  });

  it("sensitive keys are masked (strings) or replaced (others)", () => {
    fc.assert(
      fc.property(sensitiveKey, fc.oneof(fc.string(), fc.integer(), fc.constant(null)), (k, v) => {
        expect(isSensitiveKey(k)).toBe(true);
        const out = redactDict({ [k]: v });
        expect(out[k]).toBe(typeof v === "string" ? maskValue(v) : "[REDACTED]");
      }),
    );
  });

  it("free-text secrets are redacted in strings but not inside lists", () => {
    fc.assert(
      fc.property(plainKey, fc.stringMatching(/^sk-[a-zA-Z0-9]{20,40}$/), (k, sk) => {
        const out = redactDict({ [k]: `use ${sk}`, list: [`x ${sk}`, { [k]: sk }] });
        expect(out[k]).toBe("use [REDACTED]");
        expect(out.list).toEqual([`x ${sk}`, { [k]: "[REDACTED]" }]);
        expect(redactSensitiveValues(`Bearer abc.def ${sk}`)).toBe("[REDACTED] [REDACTED]");
      }),
    );
  });

  it("circular references are cut, shared references are visited twice", () => {
    fc.assert(
      fc.property(plainKey, fc.string(), (k, v) => {
        const shared = { [k]: v };
        const d: Record<string, unknown> = { a: shared, b: shared };
        d.self = d;
        const out = redactDict(d);
        expect(out.self).toEqual({ _redacted: "[CIRCULAR REFERENCE]" });
        expect(out.a).toEqual(out.b);
      }),
    );
  });

  it("nesting deeper than maxDepth becomes the max-depth placeholder", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 1, max: 4 }),
        (maxDepth, extra) => {
          let deep: Record<string, unknown> = { leaf: "x" };
          for (let i = 0; i < maxDepth + extra; i++) deep = { n: deep };
          let out = redactDict(deep, { maxDepth }) as Record<string, unknown>;
          for (let i = 0; i <= maxDepth; i++) out = out.n as Record<string, unknown>;
          expect(out).toEqual({ _redacted: "[REDACTED - max depth exceeded]" });
        },
      ),
    );
  });
});

describe("pattern exports", () => {
  it("SENSITIVE_VALUE_PATTERNS are stateless like Python's pattern.search", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-zA-Z0-9]{20,30}$/), (tail) => {
        const text = `sk-${tail}`;
        for (const p of SENSITIVE_VALUE_PATTERNS) expect(p.test(text)).toBe(p.test(text));
        expect(redactSensitiveValues(`${text} ${text}`)).toBe("[REDACTED] [REDACTED]");
      }),
    );
  });

  it("pyRegExp refuses ignoreCase patterns its i/I rewrite would corrupt", () => {
    for (const src of ["(?<id>x)", "\\p{L}", "[a-i]"]) {
      expect(() => pyRegExp(src, { ignoreCase: true })).toThrow();
    }
  });
});
