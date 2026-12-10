// TS-only: shared fakes for the runStream tests: a runner whose prepare, finalize and handle_error
// are stubbed (Python builds it with AgentRunner.__new__ and AsyncMocks), scripted chat streams and
// event helpers.
import { type Mock, vi } from "vitest";
import {
  type AgentEvent,
  type AgentRunner,
  type EventType,
  PrepareRunResult,
  RunContext,
  RunState,
} from "../../../src/index.js";
import { makeRunner } from "./runner-fakes.js";

type Dict = Record<string, unknown>;

/** One streamed chunk (an llm `StreamChunk` subset). */
export interface Chunk {
  content?: string | null;
  tool_calls?: unknown[] | null;
  model?: string | null;
}

/** A `chatStream` fake: call N yields `turns[N]` (the last entry repeats). Records its args. */
export function scriptedStream(...turns: Chunk[][]): Mock {
  let call = 0;
  return vi.fn(async function* (_messages: unknown, _options: unknown) {
    const chunks = turns[Math.min(call, turns.length - 1)] ?? [];
    call += 1;
    yield* chunks;
  });
}

/** A tool call in the llm `ToolCall` shape. */
export const toolCall = (id: string, name: string, args = "{}"): Dict => ({
  id,
  type: "function",
  function: { name, arguments: args },
});

export interface StreamRunnerOptions {
  chatStream?: Mock;
  chat?: Mock;
  context?: RunContext;
  messages?: Dict[];
  /** Python `runner._handoff_executor = ...` (null = none). */
  handoffExecutor?: unknown;
}

/** A runner with prepare/finalize/handle_error stubbed (Python `_build_stream_runner`). */
export function streamRunner(o: StreamRunnerOptions = {}): {
  runner: AgentRunner;
  ctx: RunContext;
  runState: RunState;
  finalize: Mock;
  handleError: Mock;
  prepare: Mock;
} {
  const llm = { chat: o.chat ?? vi.fn(), chatStream: o.chatStream ?? scriptedStream([]) };
  const runner = makeRunner({ llmClient: llm as never });
  const ctx = o.context ?? new RunContext({ runId: "run-test", maxTurns: 3 });
  const runState = new RunState({ runId: ctx.runId });
  runState.messages = o.messages ?? [{ role: "user", content: "hello" }];
  const prepare = vi.fn(
    async () =>
      new PrepareRunResult({ success: true, context: ctx, runState, userMessageIndex: 0 }),
  );
  runner._prepareRun = prepare;
  const finalize = vi.fn(async () => undefined);
  const handleError = vi.fn(async () => undefined);
  runner._finalizer.finalize = finalize;
  runner._finalizer.handleError = handleError;
  if (o.handoffExecutor !== undefined) {
    runner._handoffExecutor = o.handoffExecutor as AgentRunner["_handoffExecutor"];
  }
  return { runner, ctx, runState, finalize, handleError, prepare };
}

/** Collect every event of a stream. */
export async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of stream) events.push(e);
  return events;
}

/** Collect events until the stream throws; returns the events and the error. */
export async function collectUntilError(
  stream: AsyncIterable<AgentEvent>,
): Promise<{ events: AgentEvent[]; error: unknown }> {
  const events: AgentEvent[] = [];
  try {
    for await (const e of stream) events.push(e);
  } catch (error) {
    return { events, error };
  }
  return { events, error: null };
}

export const types = (events: AgentEvent[]): EventType[] => events.map((e) => e.type);
