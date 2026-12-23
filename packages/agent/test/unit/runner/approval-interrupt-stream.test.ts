// TS-only: runStream pauses for approval (interruptOnDefer) like run(), resumeStream continues it,
// and a state paused by one entry point resumes through the other.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AgentEvent,
  type AgentRunner,
  BaseAgent,
  EventType,
  Handoff,
} from "../../../src/index.js";
import { answers, asksThen, callOf, clone, ops, runnerOf } from "./approval-interrupt-fakes.js";
import { makeRunner } from "./runner-fakes.js";
import { scriptedStream } from "./stream-fakes.js";

type Dict = Record<string, unknown>;

const texts = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 3 });

/** A runner whose stream asks for `calls` on the first turn (if any), then answers "done". */
function streamRunner(calls: Dict[]): { runner: AgentRunner; seen: Dict[][] } {
  const seen: Dict[][] = [];
  const done = [{ content: "done" }];
  const inner =
    calls.length > 0 ? scriptedStream([{ tool_calls: calls }], done) : scriptedStream(done);
  const chatStream = (messages: Dict[], options: unknown) => {
    seen.push(clone(messages));
    return inner(messages, options);
  };
  return { runner: makeRunner({ llmClient: { chat: answers().chat, chatStream } as never }), seen };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

const runEnd = (events: AgentEvent[]): Dict => (events.at(-1) as AgentEvent).data;

describe("runStream pauses for approval", () => {
  it("ends with RUN_END interruptions and run_state; resumeStream runs the approved calls", async () => {
    await fc.assert(
      fc.asyncProperty(
        texts,
        fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
        async (ts, approve) => {
          const s = await ops();
          const calls = ts.map((text, i) => callOf(`call_${i}`, s.toolName, { text }));
          const { runner, seen } = streamRunner(calls);
          const first = await collect(runner.runStream(s.agent, "go"));
          expect(first.at(-1)?.type).toBe(EventType.RUN_END);
          expect(first.at(-2)?.type).toBe(EventType.AGENT_END);
          const end = runEnd(first);
          expect(end.interruptions).toEqual(
            ts.map((text, i) => ({ id: `call_${i}`, tool_name: s.toolName, arguments: { text } })),
          );
          expect(seen).toHaveLength(1); // no LLM call after the pause
          expect(s.invoked).toEqual([]);
          const state = clone(end.run_state) as Dict;
          expect(state.status).toBe("waiting_for_tool");

          const decisions = Object.fromEntries(
            ts.map((_, i) => [`call_${i}`, { approved: approve[i] === true }]),
          );
          const second = await collect(runner.resumeStream(s.agent, state, decisions));
          expect(runEnd(second).content).toBe("done");
          expect(runEnd(second).interruptions).toBeUndefined();
          expect(s.invoked).toEqual(ts.filter((_, i) => approve[i]).map((text) => ({ text })));
          // The model saw one answer per paused call: the tool result or APPROVAL DENIED.
          const toolMsgs = (seen[1] as Dict[]).filter((m) => m.role === "tool");
          expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(ts.map((_, i) => `call_${i}`));
          expect(toolMsgs.map((m) => /sent/.test(String(m.content)))).toEqual(
            ts.map((_, i) => approve[i] === true),
          );
          expect(toolMsgs.map((m) => /APPROVAL DENIED/.test(String(m.content)))).toEqual(
            ts.map((_, i) => approve[i] !== true),
          );
          // A state is answered once.
          await expect(collect(runner.resumeStream(s.agent, state, decisions))).rejects.toThrow(
            /already resumed/,
          );
        },
      ),
      { numRuns: 6 },
    );
  });

  it("a handoff after a deferred call in the same turn is answered, not run", async () => {
    const billing = new BaseAgent({ name: "billing", instructions: "Bill." });
    const s = await ops({
      agent: { handoffs: [new Handoff({ targetAgent: "billing", description: "Billing" })] },
    });
    const { runner } = streamRunner([
      callOf("call_0", s.toolName, { text: "a" }),
      callOf("call_1", "handoff_to_billing", {}),
    ]);
    runner.registerAgent(billing);
    const events = await collect(runner.runStream(s.agent, "go"));
    expect(events.some((e) => e.type === EventType.HANDOFF_START)).toBe(false);
    const state = runEnd(events).run_state as { messages: Dict[] };
    const handoffAnswer = state.messages.find((m) => m.tool_call_id === "call_1");
    expect(String(handoffAnswer?.content)).toMatch(/not performed/);
    // The paused call itself has no answer yet: resume gives it one.
    expect(state.messages.some((m) => m.tool_call_id === "call_0")).toBe(false);
  });

  it("a state paused by runStream resumes with resume(), and one paused by run() with resumeStream()", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (streamFirst) => {
        const s = await ops();
        const calls = [callOf("call_0", s.toolName, { text: "x" })];
        let state: Dict;
        if (streamFirst) {
          const { runner } = streamRunner(calls);
          state = clone(runEnd(await collect(runner.runStream(s.agent, "go"))).run_state) as Dict;
          const resp = await runnerOf(answers()).resume(s.agent, state, {
            call_0: { approved: true },
          });
          expect(resp.content).toBe("done");
        } else {
          state = clone((await runnerOf(asksThen(calls)).run(s.agent, "go")).runState) as Dict;
          const { runner } = streamRunner([]);
          const events = await collect(
            runner.resumeStream(s.agent, state, { call_0: { approved: true } }),
          );
          expect(runEnd(events).content).toBe("done");
        }
        expect(s.invoked).toEqual([{ text: "x" }]);
      }),
      { numRuns: 4 },
    );
  });

  it("resumeStream rejects a malformed state on the first pull", async () => {
    const s = await ops();
    const { runner } = streamRunner([]);
    const stream = runner.resumeStream(s.agent, { run_id: "x" }, {});
    await expect(collect(stream)).rejects.toThrow(/resume:/);
  });
});
