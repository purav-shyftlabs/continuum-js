import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { REDACTED, scrubHeaders, scrubString, scrubValue } from "../../src/cassette-scrubber.js";

// Text without upper case or "b": "AIza" and "Bearer" cannot be spelled, and "sk-" only follows a letter.
const unit = fc.constantFrom(..."acdefghijklmnopqrstuvwxyz0123456789 _.:/{}");
const clean = fc.string({ unit });
const secret = fc.oneof(
  fc.stringMatching(/^sk-[A-Za-z0-9_-]{20,40}$/),
  fc.stringMatching(/^sk-ant-[A-Za-z0-9_-]{20,40}$/),
  fc.stringMatching(/^AIza[0-9A-Za-z_-]{35}$/),
  fc.stringMatching(/^Bearer [A-Za-z0-9._~+/=-]{16,40}$/),
);

describe("scrubValue", () => {
  it("leaves values without secrets unchanged", () => {
    fc.assert(
      fc.property(fc.jsonValue({ stringUnit: unit }), (v) => {
        expect(scrubValue(v)).toEqual(v);
      }),
    );
  });

  it("redacts a secret wherever it sits (value or key), and is idempotent", () => {
    fc.assert(
      fc.property(clean, secret, clean, fc.boolean(), (a, s, b, asKey) => {
        const text = `${a} ${s} ${b}`;
        const v = { messages: [asKey ? { [text]: 1 } : { content: text }] };
        const out = JSON.stringify(scrubValue(v));
        expect(out).not.toContain(s.slice(-12));
        expect(out).toContain(REDACTED);
        expect(scrubValue(scrubValue(v))).toEqual(scrubValue(v));
      }),
    );
  });

  it("does not touch words where sk- follows a letter", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("a", "ta", "ri", "de"),
        fc.stringMatching(/^[a-z0-9]{8,20}$/),
        (h, t) => {
          expect(scrubString(`${h}sk-${t}`)).toBe(`${h}sk-${t}`);
        },
      ),
    );
  });
});

describe("scrubHeaders", () => {
  it("keeps only content-type, lower-cased", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.stringMatching(/^[A-Za-z][A-Za-z-]{0,20}$/), clean),
        fc.constantFrom("Content-Type", "content-type", "CONTENT-TYPE"),
        clean,
        (headers, ct, value) => {
          const out = scrubHeaders({ ...headers, Authorization: "Bearer x", [ct]: value });
          expect(Object.keys(out)).toEqual(["content-type"]);
          expect(out["content-type"]).toBe(value);
        },
      ),
    );
  });
});
