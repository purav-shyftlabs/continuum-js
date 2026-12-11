// Ported from tests/unit/test_max_turns_partial_response.py @ continuum 2.1.0 (fa2f7de)
// A max-turns stop: run() still raises MaxTurnsExceededError, now carrying a MAX_TURNS_REACHED
// partial response; the run is finalized (not handle_error), on_end fires, the circuit breaker is
// not penalised, and the finalizer skips the session save. Turn counts are generated.
import { PyDateTime } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RunFinalizer } from "../../../src/execution/run-finalizer.js";
import type { RunLifecycle } from "../../../src/execution/run-lifecycle.js";
import {
  AgentResponse,
  type ContextService,
  createRunContext,
  type Executor,
  MaxTurnsExceededError,
  ResponseStatus,
  RunStatus,
  type SessionService,
} from "../../../src/index.js";
import {
  makeAgent,
  makeRunner,
  runStateFor,
  runs,
  sessionClient,
  stubPrepare,
} from "./runner-fakes.js";

function makeFinalizer() {
  const sessSvc = {
    saveMessages: vi.fn(async () => undefined),
    saveToolContextState: vi.fn(async () => undefined),
  };
  const ctxSvc = { saveRunState: vi.fn(async () => undefined) };
  const lifecycle = {
    reportMetrics: vi.fn(async () => undefined),
    endTrace: vi.fn(async () => undefined),
  };
  const finalizer = new RunFinalizer({
    sessionService: sessSvc as unknown as SessionService,
    contextService: ctxSvc as unknown as ContextService,
    lifecycle: lifecycle as unknown as RunLifecycle,
    sessionClient: { isEnabled: true },
  });
  return { finalizer, sessSvc, ctxSvc, lifecycle };
}

const finalizeWith = (finalizer: RunFinalizer, response: AgentResponse, messages: unknown[] = []) =>
  finalizer.finalize(
    makeAgent(),
    createRunContext({ sessionId: "sess-1" }),
    runStateFor(),
    response,
    0,
    null,
    Date.now(),
    messages as Record<string, unknown>[],
  );

const maxTurnsResponse = (error: string | null = null) =>
  new AgentResponse({
    content: "",
    agentName: "test-agent",
    status: ResponseStatus.MAX_TURNS_REACHED,
    error,
  });

describe("TestFinalizerSessionGuard", () => {
  it("test_skips_save_messages_on_max_turns_reached", async () => {
    const { finalizer, sessSvc } = makeFinalizer();
    await finalizeWith(finalizer, maxTurnsResponse("max turns hit"));
    expect(sessSvc.saveMessages).not.toHaveBeenCalled();
  });

  it("test_run_state_still_marked_completed_on_max_turns", async () => {
    const { finalizer, ctxSvc } = makeFinalizer();
    const rs = runStateFor();
    await finalizer.finalize(
      makeAgent(),
      createRunContext({ sessionId: "sess-1" }),
      rs,
      maxTurnsResponse(),
      0,
      null,
      Date.now(),
      [],
    );
    expect(rs.status).toBe(RunStatus.COMPLETED);
    expect(ctxSvc.saveRunState).toHaveBeenCalledOnce();
  });

  it("test_tracing_ends_on_max_turns", async () => {
    const { finalizer, lifecycle } = makeFinalizer();
    await finalizeWith(finalizer, maxTurnsResponse());
    expect(lifecycle.endTrace).toHaveBeenCalledOnce();
  });

  it("test_save_messages_called_normally_on_success", async () => {
    const { finalizer, sessSvc } = makeFinalizer();
    const done = new AgentResponse({
      content: "done",
      agentName: "test-agent",
      status: ResponseStatus.SUCCESS,
      createdAt: PyDateTime.now(),
    });
    await finalizeWith(finalizer, done, [
      { role: "user", content: "q" },
      { role: "assistant", content: "done" },
    ]);
    expect(sessSvc.saveMessages).toHaveBeenCalledOnce();
  });
});

/** A runner whose executor raises MaxTurnsExceededError at `turn` (and a no-op finalizer). */
function maxTurnsRunner(turn: number) {
  const runner = makeRunner({ sessionClient: sessionClient() as never });
  const executeLoop = vi.fn(async () => {
    throw new MaxTurnsExceededError({ maxTurns: turn, currentTurn: turn, agentName: "test-agent" });
  });
  runner._executor = { executeLoop } as unknown as Executor;
  const finalizer = {
    finalize: vi.fn(async () => undefined),
    handleError: vi.fn(async () => undefined),
  };
  runner._finalizer = finalizer as unknown as RunFinalizer;
  const cb = { check: vi.fn(), recordFailure: vi.fn(), recordSuccess: vi.fn() };
  runner._circuitBreaker = cb as never;
  stubPrepare(runner, createRunContext({ sessionId: "sess-1", maxTurns: turn }), runStateFor());
  return { runner, finalizer, cb };
}

const turnArb = fc.integer({ min: 1, max: 50 });

const caught = (p: Promise<unknown>): Promise<MaxTurnsExceededError> =>
  p.then(
    () => {
      throw new Error("expected MaxTurnsExceededError");
    },
    (e: unknown) => e as MaxTurnsExceededError,
  );

describe("TestRunnerMaxTurnsExceededError", () => {
  it("test_still_raises_max_turns_exceeded_error", async () => {
    await fc.assert(
      fc.asyncProperty(turnArb, async (turn) => {
        const { runner } = maxTurnsRunner(turn);
        await expect(runner.run(makeAgent(), "q")).rejects.toBeInstanceOf(MaxTurnsExceededError);
      }),
      runs,
    );
  });

  it("test_exception_carries_partial_response", async () => {
    await fc.assert(
      fc.asyncProperty(turnArb, async (turn) => {
        const { runner } = maxTurnsRunner(turn);
        const e = await caught(runner.run(makeAgent(), "q"));
        const partial = e.partialResponse as AgentResponse;
        expect(partial).not.toBeNull();
        expect(partial.status).toBe(ResponseStatus.MAX_TURNS_REACHED);
      }),
      runs,
    );
  });

  it("test_partial_response_has_correct_run_artifacts", async () => {
    await fc.assert(
      fc.asyncProperty(turnArb, async (turn) => {
        const { runner } = maxTurnsRunner(turn);
        const e = await caught(runner.run(makeAgent(), "q"));
        const artifacts = (e.partialResponse as AgentResponse).runArtifacts ?? {};
        expect(artifacts.stopped_reason).toBe("max_turns");
        expect(artifacts.turns_used).toBe(turn);
      }),
      runs,
    );
  });

  it("test_finalize_called_not_handle_error", async () => {
    const { runner, finalizer } = maxTurnsRunner(4);
    await caught(runner.run(makeAgent(), "q"));
    expect(finalizer.finalize).toHaveBeenCalledOnce();
    expect(finalizer.handleError).not.toHaveBeenCalled();
  });

  it("test_on_end_hook_called_before_raise", async () => {
    const { runner } = maxTurnsRunner(4);
    const onEnd = vi.fn();
    const agent = makeAgent();
    agent.onEnd = onEnd;
    await caught(runner.run(agent, "q"));
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it("test_circuit_breaker_not_penalised", async () => {
    const { runner, cb } = maxTurnsRunner(4);
    await caught(runner.run(makeAgent(), "q"));
    expect(cb.recordFailure).not.toHaveBeenCalled();
  });
});
