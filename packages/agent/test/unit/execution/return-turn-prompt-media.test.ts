// TS-only: the RETURN TURN PROMPT log line never carries raw base64 media (content parts are TS-only).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { promptLine } from "../../../src/execution/executor-turn.js";

const word = fc.stringMatching(/^[a-z]{3,12}$/);
// Mixed-case base64 long enough for the redactor's safety net.
const b64 = fc
  .array(fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"), {
    minLength: 300,
    maxLength: 600,
  })
  .map((cs) => `Aa1${cs.join("")}`);

describe("promptLine", () => {
  it("shows text parts and replaces media with a placeholder", () => {
    fc.assert(
      fc.property(word, b64, (text, data) => {
        const line = promptLine({
          role: "user",
          content: [
            { type: "text", text },
            { type: "image", data, media_type: "image/png" },
          ],
        });
        expect(line.startsWith("[user] ")).toBe(true);
        expect(line).toContain(text);
        expect(line).not.toContain(data);
        expect(line).toContain("[image image/png ");
      }),
    );
  });

  it("keeps string content and the Python falsy fallbacks", () => {
    fc.assert(
      fc.property(word, (text) => {
        expect(promptLine({ role: "assistant", content: text })).toBe(`[assistant] ${text}`);
      }),
    );
    expect(promptLine({ role: "tool", content: null })).toBe("[tool] ");
    expect(promptLine({})).toBe("[?] ");
  });
});
