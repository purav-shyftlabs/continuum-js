// TS-only: a deferral inside a handoff target pauses the whole run (run() and runStream()); resume
// continues the target, then each parent settles its handoff as one that had not paused would
// (return_to_parent or not). Tampered handoff frames are refused before any tool runs.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  type AgentEvent,
  type AgentRunner,
  BaseAgent,
  EventType,
  Handoff,
} from "../../../src/index.js";
import {
  callOf,
  clone,
  type Ops,
  ops,
  runnerOf,
  type ScriptedLlm,
  scripted,
  toolCalls,
  toolMessages,
} from "./approval-interrupt-fakes.js";
import { llmResponse, makeRunner } from "./runner-fakes.js";
import { collect, scriptedStream } from "./stream-fakes.js";

type Dict = Record<string, unknown>;

interface Chain {
  target: Ops;
  root: BaseAgent;
  hops: string[];
  register(r: AgentRunner): AgentRunner;
}

/** root -> (mid ->) ops-agent, every handoff with the same return_to_parent. */
async function chain(
  depth: number,
  returnToParent: boolean,
  rootExtra: Handoff[] = [],
): Promise<Chain> {
  const target = await ops();
  const hops = depth === 2 ? ["mid", "ops-agent"] : ["ops-agent"];
  const handoff = (to: string) => new Handoff({ targetAgent: to, description: to, returnToParent });
  const mid = new BaseAgent({
    name: "mid",
    instructions: "Mid.",
    handoffs: [handoff("ops-agent")],
  });
  const root = new BaseAgent({
    name: "root",
    instructions: "Route.",
    handoffs: [handoff(hops[0] as string), ...rootExtra],
  });
  const register = (r: AgentRunner): AgentRunner => {
    r.registerAgent(target.agent);
    r.registerAgent(mid);
    return r;
  };
  return { target, root, hops, register };
}

/** The first run's LLM: each level hands off, then the target asks for `send({ text })`. */
const pausing = (c: Chain, text: string): ScriptedLlm =>
  scripted((n) => {
    const hop = c.hops[n];
    if (hop !== undefined)
      return toolCalls([callOf(`h${n}`, `handoff_to_${hop}`, { reason: "r" })]);
    return toolCalls([callOf("call_0", c.target.toolName, { text })]);
  });

/** Answers call n with `final-n`. */
const finals = (): ScriptedLlm => scripted((n) => llmResponse(`final-${n}`));

async function pauseChain(
  depth: number,
  rtp: boolean,
  text = "t",
): Promise<Chain & { state: Dict }> {
  const c = await chain(depth, rtp);
  const first = await c.register(runnerOf(pausing(c, text))).run(c.root, "go");
  expect(first.interrupted).toBe(true);
  return { ...c, state: clone(first.runState) as Dict };
}

const frames = (state: Dict): Dict[] => (state.metadata as Dict).handoff_frames as Dict[];
const runEnd = (events: AgentEvent[]): Dict => (events.at(-1) as AgentEvent).data;

describe("a deferral inside a handoff target pauses the run", () => {
  it("resume continues the target and returns to each parent as an unpaused handoff would", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 2 }),
        fc.boolean(),
        fc.boolean(),
        fc.stringMatching(/^[a-z]{1,8}$/),
        async (depth, rtp, approved, text) => {
          const c = await chain(depth, rtp);
          const first = await c.register(runnerOf(pausing(c, text))).run(c.root, "go");
          expect(first.interrupted).toBe(true);
          expect(first.agentName).toBe("ops-agent");
          expect(first.interruptions).toEqual([
            { id: "call_0", toolName: c.target.toolName, arguments: { text } },
          ]);
          const state = clone(first.runState) as Dict;
          expect(state.current_agent).toBe("ops-agent");
          expect(frames(state).map((f) => f.agent)).toEqual(["root", "mid"].slice(0, depth));
          expect(frames(state).map((f) => f.call_id)).toEqual(["h0", "h1"].slice(0, depth));
          expect(c.target.invoked).toEqual([]);

          const llm = finals();
          const resumed = await c.register(runnerOf(llm)).resume(c.root, state, {
            call_0: { approved },
          });
          expect(resumed.interrupted).toBe(false);
          expect(c.target.invoked).toEqual(approved ? [{ text }] : []);
          const answer = String(toolMessages(llm.seen[0] as Dict[]).at(-1)?.content);
          expect(answer).toMatch(approved ? /sent/ : /APPROVAL DENIED/);
          // return_to_parent: each parent's LLM runs again on its child's answer.
          expect(llm.chat).toHaveBeenCalledTimes(rtp ? depth + 1 : 1);
          expect(resumed.content).toBe(rtp ? `final-${depth}` : "final-0");
          for (let k = 1; rtp && k <= depth; k++) {
            const last = (llm.seen[k] as Dict[]).at(-1) as Dict;
            expect(last).toMatchObject({ role: "tool", content: `final-${k - 1}` });
          }
          // A state is answered once.
          await expect(c.register(runnerOf(finals())).resume(c.root, state, {})).rejects.toThrow(
            /already resumed/,
          );
        },
      ),
      { numRuns: 12 },
    );
  });

  it("a target that pauses again on resume pauses its parents again", async () => {
    const c = await pauseChain(2, true);
    const onEnd = vi.fn();
    c.target.agent.onEnd = onEnd;
    const again = scripted((n) =>
      n === 0 ? toolCalls([callOf("call_1", c.target.toolName, { text: "b" })]) : llmResponse("x"),
    );
    const second = await c.register(runnerOf(again)).resume(c.root, c.state, {
      call_0: { approved: true },
    });
    expect(second.interruptions.map((p) => p.id)).toEqual(["call_1"]);
    const state = clone(second.runState) as Dict;
    expect(frames(state).map((f) => f.agent)).toEqual(["root", "mid"]);
    const done = await c.register(runnerOf(finals())).resume(c.root, state, {
      call_1: { approved: true },
    });
    expect(done.content).toBe("final-2");
    expect(onEnd).toHaveBeenCalledTimes(2);
    expect(c.target.invoked).toEqual([{ text: "t" }, { text: "b" }]);
  });

  it("a later handoff of the turn a target paused in is answered, not run", async () => {
    const billing = new BaseAgent({ name: "billing", instructions: "Bill." });
    const c = await chain(1, true, [new Handoff({ targetAgent: "billing", description: "b" })]);
    const llm = scripted((n) =>
      n === 0
        ? toolCalls([
            callOf("h0", "handoff_to_ops-agent", {}),
            callOf("hb", "handoff_to_billing", {}),
          ])
        : toolCalls([callOf("call_0", c.target.toolName, { text: "a" })]),
    );
    const runner = c.register(runnerOf(llm));
    runner.registerAgent(billing);
    const first = await runner.run(c.root, "go");
    const rootMsgs = toolMessages(
      (frames(clone(first.runState) as Dict)[0] as Dict).messages as Dict[],
    );
    expect(rootMsgs.map((m) => m.tool_call_id)).toEqual(["hb"]);
    expect(String(rootMsgs[0]?.content)).toMatch(/not performed/);
    const resumed = await c
      .register(runnerOf(finals()))
      .resume(c.root, clone(first.runState) as Dict, {
        call_0: { approved: true },
      });
    expect(resumed.content).toBe("final-1");
  });

  it("a resumed target that fails is a failed handoff: the parent goes on", async () => {
    const c = await pauseChain(1, false);
    const onError = vi.fn();
    c.target.agent.onError = onError;
    const llm = scripted((n) => {
      if (n === 0) throw new Error("boom");
      return llmResponse("root final");
    });
    const resumed = await c.register(runnerOf(llm)).resume(c.root, c.state, {
      call_0: { approved: true },
    });
    expect(resumed.content).toBe("root final");
    expect(String(toolMessages(llm.seen[1] as Dict[]).at(-1)?.content)).toMatch(/Handoff failed/);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("runStream pauses inside a handoff target", () => {
  const streamOf = (chat: ScriptedLlm, turns: Dict[][]): AgentRunner =>
    makeRunner({ llmClient: { chat: chat.chat, chatStream: scriptedStream(...turns) } as never });

  it("RUN_END carries the pause; resumeStream settles the root's handoff as a streamed one", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (rtp, approved, byStream) => {
          const c = await chain(1, rtp);
          const targetLlm = scripted(() =>
            toolCalls([callOf("call_0", c.target.toolName, { text: "s" })]),
          );
          let state: Dict;
          if (byStream) {
            const h0 = callOf("h0", "handoff_to_ops-agent", { reason: "r" });
            const runner = c.register(streamOf(targetLlm, [[{ tool_calls: [h0] }]]));
            const events = await collect(runner.runStream(c.root, "go"));
            const end = runEnd(events);
            expect(events.at(-2)?.type).toBe(EventType.AGENT_END);
            expect(end.interruptions).toEqual([
              { id: "call_0", tool_name: c.target.toolName, arguments: { text: "s" } },
            ]);
            expect(events.some((e) => e.type === EventType.HANDOFF_END)).toBe(false);
            state = clone(end.run_state) as Dict;
          } else {
            state = (await pauseChain(1, rtp, "s")).state;
          }
          expect(frames(state).map((f) => f.agent)).toEqual(["root"]);
          const runner = c.register(streamOf(finals(), [[{ content: "root done" }]]));
          const events = await collect(
            runner.resumeStream(c.root, state, { call_0: { approved } }),
          );
          const ret = events.find((e) => e.type === EventType.HANDOFF_RETURN);
          expect(ret?.data).toEqual({ target: "ops-agent", content: "final-0" });
          expect(runEnd(events)).toMatchObject({ content: "root done" });
          expect(runEnd(events).interruptions).toBeUndefined();
        },
      ),
      { numRuns: 8 },
    );
  });

  it("the turn's other calls are answered, not run; a failed resumed target ends the stream", async () => {
    const billing = new BaseAgent({ name: "billing", instructions: "Bill." });
    const c = await chain(1, true, [new Handoff({ targetAgent: "billing", description: "b" })]);
    const calls = [
      callOf("x0", "lookup", {}),
      callOf("h0", "handoff_to_ops-agent", {}),
      callOf("hb", "handoff_to_billing", {}),
      callOf("x1", "lookup", {}),
    ];
    const targetLlm = scripted(() =>
      toolCalls([callOf("call_0", c.target.toolName, { text: "a" })]),
    );
    const runner = c.register(streamOf(targetLlm, [[{ tool_calls: calls }]]));
    runner.registerAgent(billing);
    const state = clone(runEnd(await collect(runner.runStream(c.root, "go"))).run_state) as Dict;
    const rootMsgs = toolMessages((frames(state)[0] as Dict).messages as Dict[]);
    // x0 ran before the handoff; the calls after it were not run.
    expect(rootMsgs.map((m) => m.tool_call_id)).toEqual(["x0", "hb", "x1"]);
    expect(String(rootMsgs[0]?.content)).not.toMatch(/was not run/);
    expect(String(rootMsgs[1]?.content)).toMatch(/not performed/);
    expect(String(rootMsgs[2]?.content)).toMatch(/'lookup' was not run/);

    const boom = scripted(() => {
      throw new Error("boom");
    });
    const failed = await collect(
      c.register(streamOf(boom, [[{ content: "x" }]])).resumeStream(c.root, state, {}),
    );
    expect(failed.map((e) => e.type).slice(-2)).toEqual([EventType.HANDOFF_END, EventType.RUN_END]);
    expect(failed.at(-2)?.data).toMatchObject({ target: "ops-agent", success: false });
  });

  it("a root call deferred after a streamed handoff pauses in the root", async () => {
    const billing = new BaseAgent({ name: "billing", instructions: "Bill." });
    const s = await ops({
      agent: { handoffs: [new Handoff({ targetAgent: "billing", description: "Billing" })] },
    });
    const turns = [
      [{ tool_calls: [callOf("hb", "handoff_to_billing", {})] }],
      [{ tool_calls: [callOf("call_0", s.toolName, { text: "r" })] }],
    ];
    const runner = streamOf(finals(), turns);
    runner.registerAgent(billing);
    const end = runEnd(await collect(runner.runStream(s.agent, "go")));
    const state = clone(end.run_state) as Dict;
    expect(state.current_agent).toBe("ops-agent");
    expect((state.metadata as Dict).handoff_frames).toBeUndefined();
    const resumed = await runnerOf(finals()).resume(s.agent, state, { call_0: { approved: true } });
    expect(resumed.content).toBe("final-0");
    expect(s.invoked).toEqual([{ text: "r" }]);
  });
});

/** Mutations of a paused depth-2 state that resume must refuse, with the error each gives. */
const tampers: [string, (state: Dict) => void, RegExp][] = [
  ["root renamed", (s) => ((frames(s)[0] as Dict).agent = "other"), /paused in agent 'other'/],
  ["frames emptied", (s) => ((s.metadata as Dict).handoff_frames = []), /paused in agent/],
  ["a frame not an object", (s) => frames(s).push(5 as never), /handoff_frames is invalid/],
  ["a frame agent empty", (s) => ((frames(s)[1] as Dict).agent = ""), /handoff_frames is invalid/],
  ["an agent twice", (s) => ((frames(s)[1] as Dict).agent = "root"), /handoff_frames is invalid/],
  ["no call id", (s) => delete (frames(s)[1] as Dict).call_id, /handoff_frames is invalid/],
  ["turn 0", (s) => ((frames(s)[1] as Dict).turn = 0), /handoff_frames is invalid/],
  ["turn over max", (s) => ((frames(s)[1] as Dict).turn = 99), /handoff_frames is invalid/],
  [
    "messages not a list",
    (s) => ((frames(s)[1] as Dict).messages = {}),
    /handoff_frames is invalid/,
  ],
  [
    "a message not an object",
    (s) => ((frames(s)[1] as Dict).messages as unknown[]).push(1),
    /invalid/,
  ],
  [
    "call id unknown",
    (s) => ((frames(s)[1] as Dict).call_id = "nope"),
    /handoff_frames is invalid/,
  ],
  [
    "no assistant message",
    (s) => ((frames(s)[1] as Dict).messages = [{ role: "user", content: "x" }]),
    /handoff_frames is invalid/,
  ],
  [
    "handoff call answered",
    (s) =>
      ((frames(s)[1] as Dict).messages as Dict[]).push({
        role: "tool",
        tool_call_id: "h1",
        content: "x",
      }),
    /do not match the paused turn/,
  ],
  [
    "index past the root messages",
    (s) => (((s.metadata as Dict).resume as Dict).user_message_index = 999),
    /user_message_index/,
  ],
];

describe("resume refuses tampered handoff frames", () => {
  it("each tampered state throws before any tool runs", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (rtp) => {
        for (const [, mutate, error] of tampers) {
          const c = await pauseChain(2, rtp);
          mutate(c.state);
          await expect(
            c.register(runnerOf(finals())).resume(c.root, c.state, { call_0: { approved: true } }),
          ).rejects.toThrow(error);
          expect(c.target.invoked).toEqual([]);
        }
      }),
      { numRuns: 2 },
    );
  });

  it("frames that are not a list, on the agent that paused, are refused", async () => {
    const c = await pauseChain(1, true);
    (c.state.metadata as Dict).handoff_frames = "x";
    await expect(runnerOf(finals()).resume(c.target.agent, c.state, {})).rejects.toThrow(
      /handoff_frames is invalid/,
    );
  });

  it("a frame whose call is not a handoff to the next agent, or an unregistered target, is refused; the claim is released", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("billing", "mid", "unregistered"), async (kind) => {
        const billing = new Handoff({ targetAgent: "billing", description: "b" });
        const c = await chain(1, true, [billing]);
        const first = await c.register(runnerOf(pausing(c, "t"))).run(c.root, "go");
        const state = clone(first.runState) as Dict;
        if (kind !== "unregistered") {
          const msgs = (frames(state)[0] as Dict).messages as Dict[];
          const call = ((msgs.at(-1) as Dict).tool_calls as Dict[])[0] as Dict;
          (call.function as Dict).name = `handoff_to_${kind}`;
        }
        const runner =
          kind === "unregistered" ? runnerOf(finals()) : c.register(runnerOf(finals()));
        await expect(runner.resume(c.root, state, { call_0: { approved: true } })).rejects.toThrow(
          /does not hand off to a registered 'ops-agent'/,
        );
        expect(c.target.invoked).toEqual([]);
        if (kind === "unregistered") {
          // Nothing was answered, so the same state resumes on a runner that knows the target.
          await c
            .register(runnerOf(finals()))
            .resume(c.root, state, { call_0: { approved: true } });
          expect(c.target.invoked).toEqual([{ text: "t" }]);
        }
      }),
      { numRuns: 6 },
    );
  });
});
