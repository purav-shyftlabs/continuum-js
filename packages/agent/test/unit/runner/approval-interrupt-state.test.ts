// TS-only: AgentRunner.resume against hostile or malformed paused states and decisions. Every
// rejection is a ValueError raised before any LLM call or tool run; fuzzed states never crash with
// another error type and never run the tool with arguments other than the paused ones.
import { ValueError } from "@shyftlabs/continuum-llm";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { BaseAgent, RouterAgent, RouterConfig } from "../../../src/index.js";
import { answers, clone, pause, runnerOf } from "./approval-interrupt-fakes.js";
import { workflowAgent } from "./runner-fakes.js";

type Dict = Record<string, unknown>;
type Mutation = [label: string, mutate: (s: Dict) => void, error: RegExp];

const msgs = (s: Dict): Dict[] => s.messages as Dict[];
const pending = (s: Dict): Dict[] => s.pending_tool_calls as Dict[];
const asked = (s: Dict): Dict => msgs(s).findLast((m) => m.role === "assistant") as Dict;
const fn = (tc: Dict): Dict => tc.function as Dict;
const resumeMeta = (s: Dict): Dict => (s.metadata as Dict).resume as Dict;

const NOT_RUN_STATE = /resume: state is not a run state/;
const NO_PENDING = /resume: state has no valid pending_tool_calls/;
const MISMATCH = /resume: pending_tool_calls do not match the paused turn/;
const COUNTS = /resume: state turn_count and max_turns must be positive integers/;
const INDEX = /resume: state metadata.resume.user_message_index is missing or invalid/;

const mutations: Mutation[] = [
  ["no run_id", (s) => delete s.run_id, NOT_RUN_STATE],
  ["bad status", (s) => (s.status = "nope"), NOT_RUN_STATE],
  ["bad timestamp", (s) => (s.created_at = "not a date"), NOT_RUN_STATE],
  ["numeric run_id", (s) => (s.run_id = 5), /run_id must be a non-empty string/],
  ["empty run_id", (s) => (s.run_id = ""), /run_id must be a non-empty string/],
  ["completed", (s) => (s.status = "completed"), /is not paused for approval/],
  ["negative turn", (s) => (s.turn_count = -1), COUNTS],
  ["zero turn", (s) => (s.turn_count = 0), COUNTS],
  ["NaN turn", (s) => (s.turn_count = Number.NaN), COUNTS],
  ["fraction turn", (s) => (s.turn_count = 1.5), COUNTS],
  ["string turn", (s) => (s.turn_count = "1"), COUNTS],
  ["zero max", (s) => (s.max_turns = 0), COUNTS],
  ["infinite max", (s) => (s.max_turns = Number.POSITIVE_INFINITY), COUNTS],
  ["string max", (s) => (s.max_turns = "25"), COUNTS],
  ["turn past max", (s) => Object.assign(s, { turn_count: 9, max_turns: 3 }), /exceeds max_turns/],
  ["numeric session", (s) => (s.session_id = 7), /strings or null/],
  ["object user", (s) => (s.user_id = {}), /strings or null/],
  ["list trace", (s) => (s.trace_id = []), /strings or null/],
  ["chain not list", (s) => (s.handoff_chain = "x"), /handoff_chain must be a list/],
  ["chain of strings", (s) => (s.handoff_chain = ["x"]), /handoff_chain must be a list/],
  ["messages not list", (s) => (s.messages = "x"), /messages must be a list of objects/],
  ["message not object", (s) => msgs(s).push(1 as never), /messages must be a list of objects/],
  ["pending empty", (s) => (s.pending_tool_calls = []), NO_PENDING],
  ["pending not list", (s) => (s.pending_tool_calls = "x"), NO_PENDING],
  ["pending of strings", (s) => (s.pending_tool_calls = ["call_0"]), NO_PENDING],
  ["pending without id", (s) => delete pending(s)[0]?.id, NO_PENDING],
  ["pending numeric id", (s) => ((pending(s)[0] as Dict).id = 3), NO_PENDING],
  ["pending duplicate", (s) => pending(s).push(clone(pending(s)[0] as Dict)), NO_PENDING],
  [
    "extra pending call",
    (s) => pending(s).push({ id: "evil", function: { name: "ops__send", arguments: "{}" } }),
    MISMATCH,
  ],
  ["tampered args", (s) => (fn(pending(s)[0] as Dict).arguments = '{"text":"evil"}'), MISMATCH],
  ["tampered name", (s) => (fn(pending(s)[0] as Dict).name = "ops__other"), MISMATCH],
  [
    "empty name",
    (s) => {
      fn(pending(s)[0] as Dict).name = "";
      fn((asked(s).tool_calls as Dict[])[0] as Dict).name = "";
    },
    MISMATCH,
  ],
  [
    "already answered",
    (s) => msgs(s).push({ role: "tool", tool_call_id: "call_0", content: "ok" }),
    MISMATCH,
  ],
  [
    "no assistant turn",
    (s) => (s.messages = msgs(s).filter((m) => m.role !== "assistant")),
    MISMATCH,
  ],
  ["message after turn", (s) => msgs(s).push({ role: "user", content: "x" }), MISMATCH],
  [
    "dangling call",
    (s) =>
      (asked(s).tool_calls as Dict[]).push({ id: "x", function: { name: "n", arguments: "{}" } }),
    MISMATCH,
  ],
  ["metadata not object", (s) => (s.metadata = "x"), INDEX],
  ["no resume metadata", (s) => delete (s.metadata as Dict).resume, INDEX],
  ["negative index", (s) => (resumeMeta(s).user_message_index = -1), INDEX],
  ["string index", (s) => (resumeMeta(s).user_message_index = "1"), INDEX],
  ["index past end", (s) => (resumeMeta(s).user_message_index = 99), INDEX],
];

let base: Awaited<ReturnType<typeof pause>>;
beforeAll(async () => {
  base = await pause(["hello"]);
});

async function expectRejected(state: unknown, error: RegExp, decisions: unknown = {}) {
  const llm = answers();
  const run = runnerOf(llm).resume(base.agent, state as Dict, decisions as never);
  await expect(run).rejects.toThrow(ValueError);
  await expect(run).rejects.toThrow(error);
  expect(llm.chat).not.toHaveBeenCalled();
  expect(base.invoked).toEqual([]);
}

describe("resume rejects hostile state before running anything", () => {
  it.each(mutations)("%s", async (_label, mutate, error) => {
    const state = clone(base.state);
    mutate(state);
    await expectRejected(state, error, { call_0: { approved: true } });
  });

  it("rejects decisions that are not a plain object", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant(new Map([["call_0", { approved: true }]])),
          fc.array(fc.anything(), { maxLength: 3 }),
          fc.string(),
          fc.integer(),
          fc.constant(Object.create({ call_0: { approved: true } })),
        ),
        async (decisions) => {
          await expectRejected(clone(base.state), /decisions must be a plain object/, decisions);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("rejects a non-object state", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.string(), fc.integer(), fc.constant(null), fc.array(fc.anything())),
        async (state) => expectRejected(state, /state must be the plain object/),
      ),
      { numRuns: 20 },
    );
  });

  it("rejects another agent, a workflow agent and a model-tier router", async () => {
    const runner = runnerOf(answers());
    const other = new BaseAgent({ name: "other", instructions: "x" });
    await expect(runner.resume(other, clone(base.state))).rejects.toThrow(/paused in agent/);
    await expect(runner.resume(workflowAgent("ops-agent"), clone(base.state))).rejects.toThrow(
      /workflow agents do not pause/,
    );
    overrideSettings({ smartLayerEnabled: true });
    const router = new RouterAgent({
      name: "ops-agent",
      instructions: "x",
      routerConfig: new RouterConfig({ routingStrategy: "model_tier" }),
    });
    await expect(runner.resume(router, clone(base.state))).rejects.toThrow(
      /workflow agents do not pause/,
    );
    expect(base.invoked).toEqual([]);
  });

  it("fuzzed top-level fields: a ValueError or a clean run, never a crash or a foreign call", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...Object.keys(base.state)),
        fc.anything({ withNullPrototype: true, withObjectString: true }),
        async (key, value) => {
          const s = await pause(["hello"]);
          const state = { ...clone(s.state), [key]: value };
          const resumes = [0, 1].map(() =>
            runnerOf(answers()).resume(s.agent, state, { call_0: { approved: true } }),
          );
          for (const outcome of await Promise.allSettled(resumes)) {
            if (outcome.status === "rejected") expect(outcome.reason).toBeInstanceOf(ValueError);
          }
          // At most once, and only ever with the paused arguments.
          expect(s.invoked.length).toBeLessThanOrEqual(1);
          for (const args of s.invoked) expect(args).toEqual({ text: "hello" });
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("decision keys are own properties only", () => {
  it("prototype keys never approve, an own __proto__ key does, and nothing is polluted", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("__proto__", "constructor", "toString", "hasOwnProperty"),
        async (id) => {
          const s = await pause(["x"]);
          const state = clone(s.state);
          (pending(state)[0] as Dict).id = id;
          ((asked(state).tool_calls as Dict[])[0] as Dict).id = id;
          // Inherited names are not decisions: denied.
          const llm = answers();
          await runnerOf(llm).resume(s.agent, clone(state), {});
          expect(s.invoked).toEqual([]);
          expect(String(llm.seen[0]?.at(-1)?.content)).toContain("APPROVAL DENIED");

          const s2 = await pause(["y"]);
          const state2 = clone(s2.state);
          (pending(state2)[0] as Dict).id = id;
          ((asked(state2).tool_calls as Dict[])[0] as Dict).id = id;
          const own = JSON.parse(`{"${id}": {"approved": true}}`) as Dict;
          await runnerOf(answers()).resume(s2.agent, state2, own as never);
          expect(s2.invoked).toEqual([{ text: "y" }]);
          expect(({} as Dict).approved).toBeUndefined();
        },
      ),
      { numRuns: 4 },
    );
  });

  it("null decisions deny every call; malformed decision fields deny", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant(null),
          fc.record({ call_0: fc.anything() }).filter((d) => {
            const v = d.call_0 as Dict | null;
            return !(typeof v === "object" && v !== null && v.approved === true);
          }),
        ),
        async (decisions) => {
          const s = await pause(["z"]);
          const llm = answers();
          const done = await runnerOf(llm).resume(s.agent, s.state, decisions as never);
          expect(done.content).toBe("done");
          expect(s.invoked).toEqual([]);
          expect(String(llm.seen[0]?.at(-1)?.content)).toContain("APPROVAL DENIED");
        },
      ),
      { numRuns: 15 },
    );
  });
});
