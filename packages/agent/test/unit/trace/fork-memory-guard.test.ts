// Ported from tests/unit/agent/trace/test_fork_memory_guard.py @ continuum 2.1.0 (fa2f7de)
// A forked (what-if) run never persists facts to long-term memory, even with storeMemories on:
// SessionService.saveMessages honours `disableMemory`. Answers and session ids are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SessionService } from "../../../src/index.js";
import { agentWith, runs, sessionClient, text } from "../services-fakes.js";

/** The `storeInMemory` value addMessage was called with. */
async function run(disableMemory: boolean, answer: string, sessionId: string): Promise<unknown> {
  const sc = sessionClient();
  await new SessionService({ sessionClient: sc }).saveMessages(
    agentWith({}, null, { storeMemories: true }, "a"),
    [{ role: "assistant", content: answer }],
    0,
    sessionId,
    { disableMemory },
  );
  expect(sc.addMessage).toHaveBeenCalledOnce();
  return (sc.addMessage.mock.calls[0]?.[2] as { storeInMemory?: unknown } | undefined)
    ?.storeInMemory;
}

describe("test_fork_memory_guard", () => {
  it("test_disable_memory_suppresses_store", async () => {
    await fc.assert(
      fc.asyncProperty(text, fc.stringMatching(/^[a-z0-9-]{1,12}$/), async (answer, sid) => {
        expect(await run(false, answer, sid)).toBe(true);
        expect(await run(true, answer, sid)).toBe(false);
      }),
      runs,
    );
  });
});
