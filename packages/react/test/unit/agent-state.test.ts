// TS-only: the useAgent state reducer as a pure function, on generated event sequences.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type AgentState, agentReducer, initialAgentState } from "../../src/agent-state.js";
import type { AgentEventDict } from "../../src/read-stream.js";

const ev = (type: string, data: Record<string, unknown> = {}): AgentEventDict => ({
  type,
  agent_name: "a",
  run_id: "r",
  data,
  timestamp: "2026-01-01T00:00:00",
  trace_id: null,
  span_id: null,
});

const fold = (state: AgentState, events: AgentEventDict[]): AgentState =>
  events.reduce((s, event) => agentReducer(s, { type: "event", event }), state);

describe("agentReducer (TS-only)", () => {
  it("streams deltas into content and the last assistant turn, then finishes", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string(), { maxLength: 5 }),
        fc.string(),
        fc.array(fc.string()),
        (history, input, parts) => {
          let s = initialAgentState;
          for (const h of history)
            s = agentReducer(agentReducer(s, { type: "send", input: h }), { type: "finish" });
          s = agentReducer(s, { type: "send", input });
          expect(s.status).toBe("streaming");
          const events = [
            ev("run_start"),
            ...parts.map((content) => ev("content_delta", { content })),
          ];
          s = fold(s, events);
          const content = parts.join("");
          expect(s.content).toBe(content);
          expect(s.events).toEqual(events);
          expect(s.messages).toHaveLength(2 * history.length + 2);
          expect(s.messages.slice(-2)).toEqual([
            { role: "user", content: input },
            { role: "assistant", content },
          ]);
          expect(agentReducer(s, { type: "finish" }).status).toBe("done");
          expect(agentReducer(s, { type: "stop" }).status).toBe("idle");
        },
      ),
    );
  });

  it("CONTENT_COMPLETE / RUN_END content replace the reply; RUN_ERROR sets the error and sticks", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string({ minLength: 1 }),
        fc.string(),
        (delta, final, message) => {
          let s = agentReducer(initialAgentState, { type: "send", input: "q" });
          s = fold(s, [
            ev("content_delta", { content: delta }),
            ev("content_complete", { content: final }),
          ]);
          expect(s.content).toBe(final);
          expect(s.messages.at(-1)).toEqual({ role: "assistant", content: final });
          s = fold(s, [
            ev("run_error", { error: message, error_type: "X" }),
            ev("run_end", { content: "", turn_count: 0 }),
          ]);
          expect([s.status, s.error?.message, s.content]).toEqual(["error", message, final]);
          expect(agentReducer(s, { type: "finish" }).status).toBe("error");
          const failed = agentReducer(s, { type: "send", input: "again" });
          expect([failed.status, failed.error, failed.events]).toEqual(["streaming", null, []]);
        },
      ),
    );
  });

  it("RUN_ERROR without an error field gives an empty message; error and stop only act when due", () => {
    fc.assert(
      fc.property(fc.string(), (message) => {
        let s = agentReducer(initialAgentState, { type: "send", input: "q" });
        s = fold(s, [ev("run_error", {})]);
        expect([s.status, s.error?.message]).toEqual(["error", ""]);
        const err = new Error(message);
        const failed = agentReducer(initialAgentState, { type: "error", error: err });
        expect([failed.status, failed.error]).toEqual(["error", err]);
        expect(agentReducer(initialAgentState, { type: "stop" })).toBe(initialAgentState);
        expect(agentReducer(initialAgentState, { type: "finish" })).toBe(initialAgentState);
        // Other events and non-text content are recorded but leave the reply alone.
        const t = fold(agentReducer(initialAgentState, { type: "send", input: "q" }), [
          ev("content_delta", { content: 5 }),
          ev("run_end", { content: "" }),
          ev("tool_call_start", { tool_name: message }),
        ]);
        expect([t.content, t.events.length, t.status]).toEqual(["", 3, "streaming"]);
      }),
      { numRuns: 20 },
    );
  });
});
