// TS-only: the deprecated StreamExecutor (spec 01 §3.17): the DeprecationWarning text, the event
// sequence for plain content, placeholder handoff and tool events (no tool runs), RUN_ERROR then a
// rethrow on failure, and the max_turns 0 quirk. Contents and tool names are generated.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AgentEvent,
  EventType,
  STREAM_EXECUTOR_DEPRECATION,
  StreamExecutor,
  type StreamExecutorChunk,
} from "../../../src/index.js";
import { agent, ctx, FakeToolCall, router, runs, stateWith, words } from "./executor-fakes.js";

type Dict = Record<string, unknown>;

/** A stream client yielding one turn's chunks per call. */
function streamLlm(...turns: StreamExecutorChunk[][]) {
  let i = 0;
  return {
    chatStream: vi.fn(async function* () {
      const chunks = turns[Math.min(i, turns.length - 1)] ?? [];
      i += 1;
      yield* chunks;
    }),
  };
}

async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const ident = fc.stringMatching(/^[a-z][a-z_]{1,10}$/);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("StreamExecutor", () => {
  it("emits the deprecation warning, then RUN_START, deltas, CONTENT_COMPLETE, AGENT_END, RUN_END", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(words, { minLength: 1, maxLength: 4 }), words, async (parts, q) => {
        const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
        const se = new StreamExecutor({
          llmClient: streamLlm(parts.map((content) => ({ content }))),
        });
        const events = await collect(
          se.executeStream(
            agent(),
            [{ role: "user", content: q }],
            ctx(),
            stateWith("meter-agent"),
          ),
        );
        expect(warn).toHaveBeenCalledWith(STREAM_EXECUTOR_DEPRECATION, {
          type: "DeprecationWarning",
          code: "CONTINUUM_STREAM_EXECUTOR",
        });
        const content = parts.join("");
        expect(events.map((e) => [e.type, e.data])).toEqual([
          [EventType.RUN_START, { input: q }],
          ...parts.map((p) => [EventType.CONTENT_DELTA, { content: p }]),
          [EventType.CONTENT_COMPLETE, { content }],
          [EventType.AGENT_END, { turn_count: 1 }],
          [EventType.RUN_END, { content, turn_count: 1 }],
        ]);
      }),
      runs,
    );
  });

  it("emits placeholder events for handoffs and tools without executing anything", async () => {
    await fc.assert(
      fc.asyncProperty(ident, words, async (toolName, answer) => {
        vi.spyOn(process, "emitWarning").mockImplementation(() => {});
        const calls = [
          new FakeToolCall("h1", "handoff_to_billing", "{}"),
          new FakeToolCall("t1", toolName, "{}"),
        ];
        const se = new StreamExecutor({
          llmClient: streamLlm([{ tool_calls: calls }], [{ content: answer }]),
        });
        const messages: Dict[] = [{ role: "user", content: "q" }];
        const events = await collect(
          se.executeStream(router(["billing"]), messages, ctx(), stateWith("triage")),
        );
        expect(events.slice(1, 5).map((e) => [e.type, e.data])).toEqual([
          [EventType.HANDOFF_START, { target: "billing" }],
          [
            EventType.HANDOFF_END,
            { target: "billing", note: "Streaming mode has limited handoff support" },
          ],
          [EventType.TOOL_CALL_START, { tool_name: toolName }],
          [EventType.TOOL_CALL_END, { tool_name: toolName, result: "Streaming mode" }],
        ]);
        expect(messages[2]).toEqual({
          role: "tool",
          tool_call_id: "h1",
          content:
            "Handoff to billing initiated. Note: Full handoff support requires non-streaming mode.",
        });
        expect(events.at(-1)?.data).toEqual({ content: answer, turn_count: 2 });
      }),
      runs,
    );
  });

  it("a stream failure yields RUN_ERROR and rethrows", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (msg) => {
        vi.spyOn(process, "emitWarning").mockImplementation(() => {});
        const llm = {
          // biome-ignore lint/correctness/useYield: a stream that fails before its first chunk
          chatStream: async function* (): AsyncGenerator<StreamExecutorChunk> {
            throw new TypeError(msg);
          },
        };
        const seen: AgentEvent[] = [];
        const err = await (async () => {
          for await (const e of new StreamExecutor({ llmClient: llm }).executeStream(
            agent(),
            [],
            ctx(),
            stateWith("meter-agent"),
          )) {
            seen.push(e);
          }
        })().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TypeError);
        expect(seen.map((e) => e.type)).toEqual([EventType.RUN_START, EventType.RUN_ERROR]);
        expect(seen[0]?.data).toEqual({ input: "" });
        expect(seen[1]?.data).toEqual({ error: msg, error_type: "TypeError" });
      }),
      runs,
    );
  });

  it("PARITY(py-2.1.0): max_turns 0 ends in UnboundLocalError after AGENT_END", async () => {
    vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const seen: AgentEvent[] = [];
    const err = await (async () => {
      for await (const e of new StreamExecutor({ llmClient: streamLlm() }).executeStream(
        agent(),
        [],
        ctx(0),
        stateWith("meter-agent"),
      )) {
        seen.push(e);
      }
    })().catch((e: unknown) => e);
    expect((err as Error).name).toBe("UnboundLocalError");
    expect(seen.map((e) => e.type)).toEqual([
      EventType.RUN_START,
      EventType.AGENT_END,
      EventType.RUN_ERROR,
    ]);
  });

  it("llmClient throws without a client", () => {
    expect(() => new StreamExecutor().llmClient).toThrow(
      "LLMClient not provided to StreamExecutor",
    );
  });
});
