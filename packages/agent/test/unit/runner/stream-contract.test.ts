// TS-only: the runStream contract of spec 01 §3.7 and the producer/channel design of §4.1: exact
// event sequences and payloads, laziness and backpressure, early break (no finalize, no
// handle_error), the run policy visible inside LLM calls whatever async context the consumer pulls
// from, the error and prepare-failure events, tool events, and the no-pop streaming handoff.
// Chunks, texts and names are generated.
import { AsyncLocalStorage } from "node:async_hooks";
import { getActivePolicy, type PolicyStore, pySlice } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentExecutionError,
  AgentResponse,
  BaseAgent,
  EventType,
  generateHandoffId,
  HANDOFF_TOOL_PREFIX,
  HandoffResult,
  PrepareRunResult,
  ResponseStatus,
} from "../../../src/index.js";
import { agentName, runs, words } from "./runner-fakes.js";
import {
  collect,
  collectUntilError,
  scriptedStream,
  streamRunner,
  toolCall,
  types,
} from "./stream-fakes.js";

const chunks = fc.array(fc.stringMatching(/^[A-Za-z .,]{1,8}$/), { minLength: 1, maxLength: 6 });
const plainAgent = (init: Record<string, unknown> = {}) =>
  new BaseAgent({ name: "streamer", instructions: "x", model: "gpt-4o-mini", ...init });

describe("runStream event contract (TS-only)", () => {
  it("emits the normal sequence with exact payloads and toDict wire keys", async () => {
    await fc.assert(
      fc.asyncProperty(chunks, words, async (parts, input) => {
        const { runner, ctx, finalize } = streamRunner({
          chatStream: scriptedStream(parts.map((content) => ({ content }))),
        });
        const events = await collect(runner.runStream(plainAgent(), input));
        const content = parts.join("");
        expect(types(events)).toEqual([
          EventType.RUN_START,
          EventType.AGENT_START,
          ...parts.map(() => EventType.CONTENT_DELTA),
          EventType.CONTENT_COMPLETE,
          EventType.AGENT_END,
          EventType.RUN_END,
        ]);
        expect(events.map((e) => e.data)).toEqual([
          { input },
          {},
          ...parts.map((p) => ({ content: p })),
          { content },
          { turn_count: 1 },
          { content, turn_count: 1, structured_output: null, structured_output_error: null },
        ]);
        for (const e of events) {
          expect(Object.keys(e.toDict())).toEqual([
            "type",
            "agent_name",
            "run_id",
            "data",
            "timestamp",
            "trace_id",
            "span_id",
          ]);
          expect([e.agentName, e.runId, e.traceId]).toEqual(["streamer", ctx.runId, ctx.traceId]);
        }
        expect(finalize).toHaveBeenCalledOnce();
        // The finalized messages end with the streamed answer (saved to the session).
        expect((finalize.mock.calls[0] as unknown[])[7]).toContainEqual({
          role: "assistant",
          content,
        });
      }),
      runs,
    );
  });

  it("labels list input as [messages] and hides NEED_TOOL chunks from deltas", async () => {
    await fc.assert(
      fc.asyncProperty(chunks, async (parts) => {
        const turn = [...parts.map((content) => ({ content })), { content: " NEED_TOOL: nope" }];
        const { runner } = streamRunner({ chatStream: scriptedStream(turn) });
        const events = await collect(
          runner.runStream(plainAgent(), [{ role: "user", content: "q" }]),
        );
        expect(events[0]?.data).toEqual({ input: "[messages]" });
        const deltas = events.filter((e) => e.type === EventType.CONTENT_DELTA);
        expect(deltas.map((e) => e.data.content)).toEqual(parts);
      }),
      runs,
    );
  });

  it("is lazy and backpressured: nothing runs before a pull or after an unconsumed event", async () => {
    const { runner, prepare } = streamRunner({ chatStream: scriptedStream([{ content: "hi" }]) });
    const stream = runner.runStream(plainAgent(), "hello");
    await new Promise((r) => setTimeout(r, 5));
    expect(prepare).not.toHaveBeenCalled();
    expect((await stream.next()).value?.type).toBe(EventType.RUN_START);
    await new Promise((r) => setTimeout(r, 5));
    const chatStream = (runner.llmClient as unknown as { chatStream: ReturnType<typeof vi.fn> })
      .chatStream;
    expect(chatStream).not.toHaveBeenCalled(); // parked at RUN_START until the next pull
    await stream.return();
  });

  it("an early break runs neither finalize nor handle_error, and stops the producer", async () => {
    await fc.assert(
      fc.asyncProperty(chunks, fc.nat({ max: 3 }), async (parts, stopAt) => {
        const { runner, finalize, handleError } = streamRunner({
          chatStream: scriptedStream(parts.map((content) => ({ content }))),
        });
        let seen = 0;
        for await (const _ of runner.runStream(plainAgent(), "hello")) {
          if (seen++ === stopAt) break;
        }
        await new Promise((r) => setTimeout(r, 1));
        expect(finalize).not.toHaveBeenCalled();
        expect(handleError).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("publishes the run policy inside LLM calls whatever context the consumer pulls from", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, async (name) => {
        const store = { check: () => ({ allowed: true }) } as unknown as PolicyStore;
        const seen: unknown[] = [];
        const chatStream = vi.fn(async function* () {
          seen.push(getActivePolicy()?.subject);
          yield { content: "a" };
          await new Promise((r) => setTimeout(r, 0));
          seen.push(getActivePolicy()?.policyStore === store);
          yield { content: "b" };
        });
        const { runner } = streamRunner({ chatStream });
        const stream = runner.runStream(plainAgent({ name, policyStore: store }), "hi");
        // Pull each event from a fresh async context (another ALS scope, a timer).
        const als = new AsyncLocalStorage<number>();
        const events = [];
        for (let i = 0; ; i++) {
          const r = await als.run(
            i,
            () =>
              new Promise<IteratorResult<unknown>>((resolve) => {
                setTimeout(() => resolve(stream.next()), 0);
              }),
          );
          if (r.done) break;
          events.push(r.value);
          expect(getActivePolicy()).toBeNull(); // never leaks to the consumer
        }
        expect(seen).toEqual([name, true]);
      }),
      runs,
    );
  });

  it("delivers RUN_ERROR and RUN_END before the error, wrapping non-agent errors", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (message) => {
        const chatStream = vi.fn(async function* () {
          yield* [];
          throw new TypeError(message);
        });
        const { runner, handleError } = streamRunner({ chatStream });
        const { events, error } = await collectUntilError(runner.runStream(plainAgent(), "hi"));
        expect(types(events).slice(-2)).toEqual([EventType.RUN_ERROR, EventType.RUN_END]);
        expect(events.at(-2)?.data).toEqual({ error: message, error_type: "TypeError" });
        expect(events.at(-1)?.data).toEqual({ content: "", turn_count: 1 });
        expect(types(events)).not.toContain(EventType.AGENT_END);
        expect(error).toBeInstanceOf(AgentExecutionError);
        expect((error as Error).message).toBe(message);
        expect(handleError).toHaveBeenCalledOnce();
      }),
      runs,
    );
  });

  it("reports a prepare failure as ValidationError with a fresh run id and the caller trace id", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(words, { nil: null }), words, async (error, traceId) => {
        const { runner } = streamRunner();
        runner._prepareRun = vi.fn(
          async () =>
            new PrepareRunResult({
              success: false,
              errorResponse: new AgentResponse({
                content: "",
                agentName: "streamer",
                status: ResponseStatus.ERROR,
                error,
              }),
            }),
        );
        const events = await collect(runner.runStream(plainAgent(), "hi", { traceId }));
        expect(events.map((e) => [e.type, e.data, e.traceId])).toEqual([
          [
            EventType.RUN_ERROR,
            { error: error || "Input validation failed", error_type: "ValidationError" },
            traceId,
          ],
          [EventType.RUN_END, { content: "", turn_count: 0 }, traceId],
        ]);
        expect(events[0]?.runId).toBe(events[1]?.runId);
        expect(events[0]?.runId).toMatch(/^run_/);
      }),
      runs,
    );
  });

  it("emits TOOL_CALL_START/END (result cut to 500 chars) and TOOL_CALL_ERROR", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, fc.string({ maxLength: 700 }), words, async (tool, out, err) => {
        const { runner } = streamRunner({
          chatStream: scriptedStream(
            [{ tool_calls: [toolCall("c1", tool), toolCall("c2", tool)] }],
            [{ content: "done" }],
          ),
        });
        let call = 0;
        runner._toolService.executeToolCall = vi.fn(async (_a, tc) => {
          if (call++ === 1) throw new Error(err);
          return [
            { role: "tool", tool_call_id: (tc as { id: string }).id, content: out },
            null,
          ] as never;
        });
        const events = await collect(runner.runStream(plainAgent(), "hi"));
        const toolEvents = events.filter((e) => e.type.startsWith("tool_call"));
        expect(toolEvents.map((e) => [e.type, e.data])).toEqual([
          [EventType.TOOL_CALL_START, { tool_name: tool }],
          [EventType.TOOL_CALL_END, { tool_name: tool, result: pySlice(out, 0, 500) }],
          [EventType.TOOL_CALL_START, { tool_name: tool }],
          [EventType.TOOL_CALL_ERROR, { tool_name: tool, error: err }],
        ]);
        expect(events.at(-1)?.data.turn_count).toBe(2);
      }),
      runs,
    );
  });

  it("a successful streaming handoff continues the parent loop without popping (parity)", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, words, async (target, child, final) => {
        const chatStream = scriptedStream(
          [{ tool_calls: [toolCall("h1", `${HANDOFF_TOOL_PREFIX}${target}`)] }],
          [{ content: final }],
        );
        const executeHandoff = vi.fn(
          async () =>
            new HandoffResult({
              handoffId: generateHandoffId(),
              fromAgent: "streamer",
              toAgent: target,
              success: true,
              response: new AgentResponse({
                content: child,
                agentName: target,
                status: ResponseStatus.SUCCESS,
              }),
            }),
        );
        const { runner, runState } = streamRunner({
          chatStream,
          handoffExecutor: { executeHandoff },
        });
        runState.pushAgent("streamer");
        const agent = plainAgent();
        vi.spyOn(agent, "isHandoffToolCall").mockImplementation((n: string) =>
          n === `${HANDOFF_TOOL_PREFIX}${target}` ? [true, target] : [false, null],
        );
        const events = await collect(runner.runStream(agent, "hi"));
        // The parent LLM ran again after the child answered; its answer ends the run.
        expect(chatStream).toHaveBeenCalledTimes(2);
        expect(events.at(-1)?.data).toMatchObject({ content: final, turn_count: 2 });
        expect(runState.getAgentStackSnapshot()).toEqual(["streamer"]);
        // The child's (tool) answer is in the parent's history for its second call.
        const second = (chatStream.mock.calls[1] as [Record<string, unknown>[]])[0];
        expect(second).toContainEqual({ role: "tool", tool_call_id: "h1", content: child });
      }),
      runs,
    );
  });
});
