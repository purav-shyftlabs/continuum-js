// Property tests for utils.sanitization (spec 03 section 3.3 "Sanitisation").
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  detectInjectionPatterns,
  INJECTION_PATTERNS,
  InvalidIdentifierError,
  pyLen,
  pyRepr,
  pyStrip,
  sanitizeMessageContent,
  sanitizeUserInput,
  validateConversationId,
  validateUserId,
} from "../../../src/index.js";

const INVISIBLE = [..."​‌‍‎‏‪‫‬‭‮⁠⁡⁢⁣⁤﻿­"];
const CONTROL = [...Array(32).keys(), 127]
  .filter((c) => c !== 9 && c !== 10 && c !== 13)
  .map((c) => String.fromCharCode(c));
const ID_CHARS = [..."abcXYZ0129-_.@|"];
const goodId = fc
  .array(fc.constantFrom(...ID_CHARS), { minLength: 1, maxLength: 128 })
  .map((a) => a.join(""));
const noise = fc
  .array(fc.constantFrom(...INVISIBLE, " ", "\t", "　"), { maxLength: 4 })
  .map((a) => a.join(""));

describe("utils.sanitization", () => {
  it("INJECTION_PATTERNS keep the Python pattern sources", () => {
    expect(INJECTION_PATTERNS.map((p) => p.pattern)).toEqual([
      "(?i)ignore\\s+(all\\s+)?previous\\s+instructions",
      "(?i)you\\s+are\\s+now\\s+(a|an)\\s+",
      "(?i)system:\\s*",
      "(?i)<<\\s*SYS\\s*>>",
      "(?i)\\[INST\\]",
      "(?i)###\\s*(system|instruction|prompt)",
    ]);
  });

  it("detectInjectionPatterns finds each pattern in any surrounding text, any case", () => {
    const samples = [
      "IGNORE all　previous\ninstructions",
      "you are now an ",
      "SyStEm:",
      "<< sys >>",
      "[inst]",
      "### Prompt",
    ];
    fc.assert(
      fc.property(fc.nat(5), fc.string(), fc.string(), (i, a, b) => {
        expect(detectInjectionPatterns(`${a} ${samples[i]} ${b}`)).toContain(
          INJECTION_PATTERNS[i]!.pattern,
        );
      }),
    );
    // U+FEFF is not whitespace in Python, so it does not join the words
    expect(detectInjectionPatterns("system:﻿")).toEqual(["(?i)system:\\s*"]);
    expect(detectInjectionPatterns("ignore﻿previous instructions")).toEqual([]);
  });

  it("sanitizeUserInput truncates by code points, then strips control and invisible characters", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(fc.string({ unit: "binary" }), fc.constantFrom(...INVISIBLE, ...CONTROL)),
          { maxLength: 30 },
        ),
        fc.integer({ min: 1, max: 40 }),
        (parts, maxLength) => {
          const text = parts.join("");
          const out = sanitizeUserInput(text, { maxLength });
          expect(pyLen(out)).toBeLessThanOrEqual(maxLength);
          for (const c of [...INVISIBLE, ...CONTROL]) expect(out).not.toContain(c);
          expect(sanitizeUserInput(text, { maxLength, stripControlChars: false })).toBe(
            Array.from(text).slice(0, maxLength).join(""),
          );
        },
      ),
    );
  });

  it("sanitizeMessageContent only touches user messages with content, returning a copy", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("user", "assistant", "system", "tool"),
        fc.string(),
        (role, content) => {
          const msg = { role, content: `${content}​` };
          const out = sanitizeMessageContent(msg);
          if (role === "user") {
            expect(out).not.toBe(msg);
            expect(out.content).toBe(sanitizeUserInput(msg.content));
          } else expect(out).toBe(msg);
          expect(msg.content.endsWith("​")).toBe(true);
        },
      ),
    );
  });

  it("valid ids survive, with whitespace and invisible characters stripped", () => {
    fc.assert(
      fc.property(noise, goodId, noise, (l, id, r) => {
        expect(validateUserId(l + id + r)).toBe(id);
        expect(validateConversationId(id)).toBe(id);
      }),
    );
  });

  it("empty, whitespace-only and invisible-only ids are anonymous (null)", () => {
    fc.assert(
      fc.property(noise, (n) => validateUserId(n) === null && validateUserId(null) === null),
    );
  });

  it("over-long ids and disallowed characters raise InvalidIdentifierError with Python's message", () => {
    fc.assert(
      fc.property(goodId, fc.integer({ min: 1, max: 20 }), (id, extra) => {
        const long = id + "a".repeat(129 - pyLen(id) + extra - 1);
        expect(() => validateUserId(long)).toThrow(
          `Invalid user_id: length ${pyLen(long)} exceeds maximum of 128`,
        );
      }),
    );
    fc.assert(
      fc.property(
        fc
          .string({ unit: "binary", minLength: 1, maxLength: 1 })
          .filter(
            (c) =>
              !ID_CHARS.includes(c) &&
              !/[a-zA-Z0-9]/.test(c) &&
              pyStrip(c) === c &&
              !INVISIBLE.includes(c),
          ),
        fc.string({ maxLength: 5 }).map((s) => s.replace(/[^a-z]/g, "")),
        (bad, pre) => {
          const value = `a${pre}${bad}b`;
          try {
            validateConversationId(value);
            expect.unreachable();
          } catch (e) {
            expect(e).toBeInstanceOf(InvalidIdentifierError);
            const err = e as InvalidIdentifierError;
            expect([err.name, err.field, err.value]).toEqual([
              "InvalidIdentifierError",
              "conversation_id",
              value,
            ]);
            expect(err.message).toBe(
              `Invalid conversation_id: contains disallowed character ${pyRepr(bad)}; allowed characters are letters, digits, and - _ . @ |`,
            );
          }
        },
      ),
    );
  });
});
