// Ported from tests/unit/test_agent_runner_save_turn.py @ continuum 2.1.0 (fa2f7de)
// AgentRunner.saveTurn writes exactly one (user, assistant) pair to the session, with the agent's
// memory settings; it is a no-op without an enabled session client. Messages and ids are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentRunner } from "../../../src/index.js";
import {
  agentName,
  cleanId,
  makeAgent,
  makeRunner,
  runs,
  sessionClient,
  words,
} from "./runner-fakes.js";

function runnerWith(enabled = true): [AgentRunner, ReturnType<typeof sessionClient>] {
  const sc = sessionClient({ enabled });
  return [makeRunner({ sessionClient: sc as never }), sc];
}

type AddOptions = {
  agentId?: unknown;
  storeInMemory?: unknown;
  extractionPrompt?: unknown;
};
const optionsOf = (sc: ReturnType<typeof sessionClient>): AddOptions[] =>
  sc.addMessage.mock.calls.map((c) => c[2] as AddOptions);

describe("TestSaveTurnBasic", () => {
  it("test_writes_user_then_assistant", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, async (q, a) => {
        const [runner, sc] = runnerWith();
        await runner.saveTurn("sess-1", q, a);
        expect(sc.addMessage).toHaveBeenCalledTimes(2);
        expect(sc.addMessage.mock.calls[0]?.[1]).toEqual({ role: "user", content: q });
        expect(sc.addMessage.mock.calls[1]?.[1]).toEqual({ role: "assistant", content: a });
      }),
      runs,
    );
  });

  it("test_passes_session_id_to_both_calls", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (sid) => {
        const [runner, sc] = runnerWith();
        await runner.saveTurn(sid, "q", "a");
        for (const call of sc.addMessage.mock.calls) expect(call[0]).toBe(sid);
      }),
      runs,
    );
  });

  it("test_noop_when_session_disabled", async () => {
    const [runner, sc] = runnerWith(false);
    await runner.saveTurn("sess-1", "q", "a");
    expect(sc.addMessage).not.toHaveBeenCalled();
  });

  it("test_noop_when_session_client_is_none", async () => {
    const [runner, sc] = runnerWith();
    runner._sessionClient = null;
    await runner.saveTurn("sess-1", "q", "a");
    expect(sc.addMessage).not.toHaveBeenCalled();
  });
});

describe("TestSaveTurnWithAgent", () => {
  it("test_no_memory_storage_when_agent_is_none", async () => {
    const [runner, sc] = runnerWith();
    await runner.saveTurn("sess-1", "q", "a", { agent: null });
    for (const o of optionsOf(sc)) expect(o.storeInMemory).toBe(false);
  });

  it("test_no_memory_storage_when_store_memories_false", async () => {
    const [runner, sc] = runnerWith();
    await runner.saveTurn("sess-1", "q", "a", {
      agent: makeAgent({}, {}, { storeMemories: false }),
    });
    for (const o of optionsOf(sc)) expect(o.storeInMemory).toBe(false);
  });

  it("test_memory_storage_when_store_memories_true", async () => {
    const [runner, sc] = runnerWith();
    await runner.saveTurn("sess-1", "q", "a", {
      agent: makeAgent({}, {}, { storeMemories: true }),
    });
    for (const o of optionsOf(sc)) expect(o.storeInMemory).toBe(true);
  });

  it("test_agent_id_passed_when_agent_provided", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, async (name) => {
        const [runner, sc] = runnerWith();
        await runner.saveTurn("sess-1", "q", "a", { agent: makeAgent({ name }) });
        for (const o of optionsOf(sc)) expect(o.agentId).toBe(name);
      }),
      runs,
    );
  });

  it("test_extraction_prompt_passed_through", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (prompt) => {
        const [runner, sc] = runnerWith();
        const agent = makeAgent({}, {}, { storeMemories: true, extractionPrompt: prompt });
        await runner.saveTurn("sess-1", "q", "a", { agent });
        for (const o of optionsOf(sc)) expect(o.extractionPrompt).toBe(prompt);
      }),
      runs,
    );
  });
});
