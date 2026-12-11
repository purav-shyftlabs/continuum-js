// Ported from tests/unit/test_output_scanner_streaming.py @ continuum 2.1.0 (fa2f7de)
// output_scanners apply BEFORE tokens reach the client in runStream: with scanners, per-token
// CONTENT_DELTA events are suppressed and one redacted CONTENT_COMPLETE is emitted; without them
// tokens stream as before. Also the shared applyOutputScanners (chaining, fail-open) and
// lastUserPrompt (dict and ChatMessage shapes). Emails, prompts and texts are generated.
import { ChatMessage } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentConfig,
  AgentMemoryConfig,
  applyOutputScanners,
  BaseAgent,
  EventType,
  lastUserPrompt,
  type OutputScanner,
} from "../../../src/index.js";
import { runs, words } from "./runner-fakes.js";
import { collect, scriptedStream, streamRunner } from "./stream-fakes.js";

const REDACTED = "[REDACTED]";
const email = fc
  .tuple(fc.stringMatching(/^[a-z]{1,8}$/), fc.stringMatching(/^[a-z]{1,8}$/))
  .map(([user, host]) => `${user}@${host}.com`);
const text = fc.stringMatching(/^[A-Za-z ]{0,20}$/);

const redactor =
  (secret: string): OutputScanner =>
  (_prompt, output) => [output.split(secret).join(REDACTED), true, null];

function agent(scanners: OutputScanner[] = []): BaseAgent {
  return new BaseAgent({
    name: "a",
    instructions: "x",
    model: "model-x",
    config: new AgentConfig({ outputScanners: scanners }),
    memoryConfig: new AgentMemoryConfig(),
  });
}

const msg = (role: string, content: string | null) => ChatMessage.parse({ role, content });

describe("TestApplyOutputScanners", () => {
  it("test_redacts", () => {
    fc.assert(
      fc.property(email, text, (secret, prefix) => {
        const out = applyOutputScanners(agent([redactor(secret)]), "p", `${prefix}${secret}`);
        expect(out).toBe(`${prefix}${REDACTED}`);
      }),
    );
  });

  it("test_no_scanners_is_passthrough", () => {
    fc.assert(
      fc.property(text, (t) => {
        expect(applyOutputScanners(agent([]), "p", t)).toBe(t);
      }),
    );
  });

  it("test_chained_scanners_apply_in_order", () => {
    const upper: OutputScanner = (_p, output) => [output.toUpperCase(), true, null];
    fc.assert(
      fc.property(email, text, (secret, prefix) => {
        const out = applyOutputScanners(agent([redactor(secret), upper]), "p", prefix + secret);
        expect(out).toBe(`${prefix}${REDACTED}`.toUpperCase()); // redact, then uppercase
      }),
    );
  });

  it("test_fail_open_on_scanner_exception", () => {
    const boom: OutputScanner = () => {
      throw new Error("scanner crashed");
    };
    fc.assert(
      fc.property(words, (t) => {
        expect(applyOutputScanners(agent([boom]), "p", t)).toBe(t);
      }),
    );
  });
});

describe("TestLastUserPrompt", () => {
  const convo = fc.array(fc.tuple(fc.constantFrom("user", "assistant", "system"), words), {
    minLength: 1,
    maxLength: 6,
  });
  const expected = (pairs: [string, string][]) =>
    [...pairs].reverse().find(([role]) => role === "user")?.[1] ?? "";

  it("test_reads_dict_messages", () => {
    fc.assert(
      fc.property(convo, (pairs) => {
        const messages = pairs.map(([role, content]) => ({ role, content }));
        expect(lastUserPrompt(messages)).toBe(expected(pairs));
      }),
    );
  });

  it("test_reads_chat_message_models", () => {
    fc.assert(
      fc.property(convo, (pairs) => {
        expect(lastUserPrompt(pairs.map(([r, c]) => msg(r, c)))).toBe(expected(pairs));
      }),
    );
  });

  it("test_reads_mixed_shapes", () => {
    fc.assert(
      fc.property(convo, (pairs) => {
        const messages = pairs.map(([role, content], i) =>
          i % 2 === 0 ? msg(role, content) : { role, content },
        );
        expect(lastUserPrompt(messages)).toBe(expected(pairs));
      }),
    );
  });

  it("test_empty_and_none_are_safe", () => {
    expect(lastUserPrompt(null)).toBe("");
    expect(lastUserPrompt([])).toBe("");
  });

  it("test_no_user_message_returns_empty", () => {
    fc.assert(
      fc.property(words, (t) => {
        expect(lastUserPrompt([msg("assistant", t)])).toBe("");
      }),
    );
  });

  it("test_chat_message_with_no_content", () => {
    // content is optional on ChatMessage (tool-call turns carry none).
    expect(lastUserPrompt([msg("user", null)])).toBe("");
  });

  it("test_finalizer_path_does_not_raise_with_model_messages", () => {
    // The exact call the finalizer makes: the scanner prompt built from `response.messages`.
    fc.assert(
      fc.property(email, (secret) => {
        const messages = [msg("user", `mail ${secret}`)];
        const out = applyOutputScanners(
          agent([redactor(secret)]),
          lastUserPrompt(messages),
          secret,
        );
        expect(out).toBe(REDACTED);
      }),
    );
  });
});

describe("TestStreamingOutputScanner", () => {
  const stream = (prefix: string, secret: string) =>
    scriptedStream([{ content: prefix }, { content: secret }]);
  const prefix = fc.stringMatching(/^[A-Za-z][A-Za-z ]{0,15} $/);

  it("test_scanners_suppress_raw_deltas_and_redact_complete", async () => {
    await fc.assert(
      fc.asyncProperty(prefix, email, async (pre, secret) => {
        const { runner } = streamRunner({ chatStream: stream(pre, secret) });
        const events = await collect(runner.runStream(agent([redactor(secret)]), "what?"));
        // No raw token ever streamed out.
        expect(events.filter((e) => e.type === EventType.CONTENT_DELTA)).toEqual([]);
        // The only content the client sees is the redacted complete.
        const completes = events.filter((e) => e.type === EventType.CONTENT_COMPLETE);
        expect(completes.map((e) => e.data.content)).toEqual([`${pre}${REDACTED}`]);
      }),
      runs,
    );
  });

  it("test_no_scanners_streams_raw_deltas", async () => {
    await fc.assert(
      fc.asyncProperty(prefix, email, async (pre, secret) => {
        const { runner } = streamRunner({ chatStream: stream(pre, secret) });
        const events = await collect(runner.runStream(agent([]), "what?"));
        const deltas = events.filter((e) => e.type === EventType.CONTENT_DELTA);
        // Tokens streamed live, the raw email included.
        expect(deltas.map((e) => e.data.content).join("")).toBe(pre + secret);
      }),
      runs,
    );
  });
});
