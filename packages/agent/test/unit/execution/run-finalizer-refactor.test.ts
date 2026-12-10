// Ported from tests/unit/test_run_finalizer_refactor.py @ continuum 2.1.0 (fa2f7de)
// RunFinalizer.finalize passes userMessageIndex and the session id through to
// SessionService.saveMessages, and skips the save without logToSession or a session id. Indexes,
// session ids and messages are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RunFinalizer } from "../../../src/execution/run-finalizer.js";
import type { RunLifecycle } from "../../../src/execution/run-lifecycle.js";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentResponse,
  BaseAgent,
  type ContextService,
  ResponseStatus,
  type SessionService,
} from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { runState, runs, words } from "./fakes.js";

function makeAgent(logToSession = true): BaseAgent {
  return new BaseAgent({
    name: "finalizer-agent",
    instructions: "test",
    config: new AgentConfig({ logToSession }),
    memoryConfig: new AgentMemoryConfig(),
  });
}

function makeFinalizer() {
  const session = {
    saveMessages: vi.fn(async (..._args: unknown[]) => {}),
    saveToolContextState: vi.fn(async () => {}),
  };
  const finalizer = new RunFinalizer({
    sessionService: session as unknown as SessionService,
    contextService: { saveRunState: vi.fn(async () => {}) } as unknown as ContextService,
    lifecycle: {
      reportMetrics: vi.fn(async () => {}),
      endTrace: vi.fn(async () => {}),
    } as unknown as RunLifecycle,
    sessionClient: { isEnabled: true },
  });
  return { finalizer, session };
}

const response = () =>
  new AgentResponse({
    content: "final answer",
    agentName: "finalizer-agent",
    status: ResponseStatus.SUCCESS,
  });

const conversation = fc
  .array(words, { minLength: 1, maxLength: 4 })
  .map((sys) => [
    ...sys.map((content) => ({ role: "system", content })),
    { role: "user", content: "hello" },
    { role: "assistant", content: "final answer" },
  ]);

async function finalize(
  agent: BaseAgent,
  sessionId: string | null,
  index: number,
  messages: Record<string, unknown>[],
) {
  const { finalizer, session } = makeFinalizer();
  const ctx = createRunContext({ sessionId });
  await finalizer.finalize(
    agent,
    ctx,
    runState("finalizer-agent"),
    response(),
    index,
    null,
    Date.now(),
    messages,
  );
  return session.saveMessages;
}

describe("TestUserMessageIndexPassthrough", () => {
  it("test_index_passed_to_save_messages", async () => {
    await fc.assert(
      fc.asyncProperty(conversation, async (messages) => {
        const index = messages.length - 2;
        const save = await finalize(makeAgent(), "sess-1", index, messages);
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0]?.[2]).toBe(index);
      }),
      runs,
    );
  });

  it("test_index_zero_passes_through", async () => {
    const save = await finalize(makeAgent(), "sess-1", 0, [
      { role: "user", content: "q" },
      { role: "assistant", content: "a" },
    ]);
    expect(save.mock.calls[0]?.[2]).toBe(0);
  });
});

describe("TestSaveSessionDataGuards", () => {
  it("test_skips_save_when_log_to_session_false", async () => {
    expect(await finalize(makeAgent(false), "sess-1", 0, [])).not.toHaveBeenCalled();
  });

  it("test_skips_save_when_no_session_id", async () => {
    expect(await finalize(makeAgent(), null, 0, [])).not.toHaveBeenCalled();
  });

  it("test_session_id_passed_to_save_messages", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z0-9:-]{1,20}$/), async (sessionId) => {
        const save = await finalize(makeAgent(), sessionId, 1, [
          { role: "user", content: "q" },
          { role: "assistant", content: "a" },
        ]);
        expect(save.mock.calls[0]?.[3]).toBe(sessionId);
      }),
      runs,
    );
  });
});
