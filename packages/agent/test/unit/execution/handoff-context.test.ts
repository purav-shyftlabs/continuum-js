// Ported from tests/unit/test_handoff_context.py @ continuum 2.1.0 (fa2f7de)
// HandoffExecutor context propagation: the target RunContext keeps the session and conversation ids
// and sets isHandoff without mutating the source context; the recipient's lifecycle hooks fire.
// Ids are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { BaseAgent, HandoffExecutor, type HandoffManager } from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { handoffCall, makeHandoffExecutor, runState, runs, scriptedManager } from "./fakes.js";

const id = fc.stringMatching(/^[a-z0-9-]{1,16}$/);
const agent = (name: string) => new BaseAgent({ name, instructions: "test" });

async function handoff(he: HandoffExecutor, ctx = createRunContext({ sessionId: "sess-1" })) {
  return he.executeHandoff(
    agent("agent-a"),
    "agent-b",
    handoffCall("agent-b"),
    [],
    ctx,
    runState("agent-a"),
  );
}

describe("TestHandoffSetsIsHandoffFlag", () => {
  it("test_target_context_has_is_handoff_true", async () => {
    const { he, captured } = makeHandoffExecutor();
    const result = await handoff(he);
    expect(result.success).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.isHandoff).toBe(true);
  });

  it("test_source_context_is_handoff_remains_false", async () => {
    const { he } = makeHandoffExecutor();
    const ctx = createRunContext({ sessionId: "sess-1" });
    expect(ctx.isHandoff).toBe(false);
    await handoff(he, ctx);
    expect(ctx.isHandoff).toBe(false);
  });
});

describe("TestHandoffPreservesConversationId", () => {
  it("test_conversation_id_copied_to_target_context", async () => {
    await fc.assert(
      fc.asyncProperty(id, async (conversationId) => {
        const { he, captured } = makeHandoffExecutor();
        await handoff(he, createRunContext({ sessionId: "sess-1", conversationId }));
        expect(captured[0]?.conversationId).toBe(conversationId);
      }),
      runs,
    );
  });

  it("test_none_conversation_id_propagates", async () => {
    const { he, captured } = makeHandoffExecutor();
    await handoff(he);
    expect(captured[0]?.conversationId).toBeNull();
  });

  it("test_session_id_also_preserved", async () => {
    await fc.assert(
      fc.asyncProperty(id, async (sessionId) => {
        const { he, captured } = makeHandoffExecutor();
        await handoff(he, createRunContext({ sessionId, conversationId: "conv-1" }));
        expect(captured[0]?.sessionId).toBe(sessionId);
      }),
      runs,
    );
  });
});

describe("TestHandoffFailures", () => {
  it("test_returns_failure_when_target_not_registered", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/), async (target) => {
        const source = agent("agent-a");
        source.getHandoff = vi.fn(() => null);
        const he = new HandoffExecutor({
          handoffManager: scriptedManager() as unknown as HandoffManager,
          agentRegistry: {},
          executor: { executeLoop: vi.fn() },
        });
        const result = await he.executeHandoff(
          source,
          target,
          handoffCall(target),
          [],
          createRunContext(),
          runState("agent-a"),
        );
        expect(result.success).toBe(false);
        expect(result.error).toContain(target);
      }),
      runs,
    );
  });
});

describe("TestHandoffRecipientLifecycleHooks", () => {
  it("test_recipient_on_start_and_on_end_fire", async () => {
    const target = agent("agent-b");
    target.onStart = vi.fn();
    target.onEnd = vi.fn();
    const { he } = makeHandoffExecutor(target);
    const result = await handoff(he);
    expect(result.success).toBe(true);
    expect(target.onStart).toHaveBeenCalledTimes(1);
    expect(vi.mocked(target.onStart).mock.calls[0]?.[0]).toBe(target);
    expect(target.onEnd).toHaveBeenCalledTimes(1);
    const [endAgent, endCtx] = vi.mocked(target.onEnd).mock.calls[0] ?? [];
    expect(endAgent).toBe(target);
    expect(endCtx?.response).toBe(result.response);
  });

  it("test_recipient_on_start_fires_before_on_end", async () => {
    const target = agent("agent-b");
    const order: string[] = [];
    target.onStart = vi.fn(() => void order.push("start"));
    target.onEnd = vi.fn(() => void order.push("end"));
    const { he } = makeHandoffExecutor(target);
    await handoff(he);
    expect(order).toEqual(["start", "end"]);
  });

  it("test_recipient_on_error_fires_on_failure", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1 }), async (msg) => {
        const target = agent("agent-b");
        target.onStart = vi.fn();
        target.onEnd = vi.fn();
        target.onError = vi.fn();
        const boom = new Error(msg);
        const { he } = makeHandoffExecutor(target, { fails: boom });
        const result = await handoff(he);
        expect(result.success).toBe(false);
        expect(result.error).toBe(msg);
        expect(target.onStart).toHaveBeenCalledTimes(1);
        expect(target.onError).toHaveBeenCalledTimes(1);
        const [errAgent, err] = vi.mocked(target.onError).mock.calls[0] ?? [];
        expect(errAgent).toBe(target);
        expect(err).toBe(boom);
        expect(target.onEnd).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_raising_on_end_does_not_mask_success_as_failure", async () => {
    const target = agent("agent-b");
    target.onEnd = vi.fn(() => {
      throw new Error("hook blew up");
    });
    target.onError = vi.fn();
    const { he } = makeHandoffExecutor(target);
    const result = await handoff(he);
    expect(result.success).toBe(false);
    expect(target.onEnd).toHaveBeenCalledTimes(1);
    expect(target.onError).not.toHaveBeenCalled();
  });

  it("test_no_hooks_configured_is_safe", async () => {
    const { he } = makeHandoffExecutor(agent("agent-b"));
    expect((await handoff(he)).success).toBe(true);
  });
});
