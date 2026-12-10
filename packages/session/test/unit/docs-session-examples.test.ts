// Ported from tests/unit/test_docs_session_examples.py @ continuum 2.1.0 (fa2f7de)
//
// The documented session flows actually run. The Python doc-text checks (docs/session.md,
// docs/index.html) map to the TS docs suite; see parity-exceptions.yaml.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bindPrincipal, SessionOwnershipError } from "../../src/index.js";
import { memoryClient } from "./client-helpers.js";

const id = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const runs = { numRuns: 15 };
const noMem = { storeInMemory: false };
const client = (requirePrincipal = false) => memoryClient({ require_principal: requirePrincipal });

describe("TestDocumentedFlows", () => {
  it("test_quick_start", async () => {
    await fc.assert(
      fc.asyncProperty(
        id,
        fc.array(fc.string(), { minLength: 1, maxLength: 5 }),
        async (user, texts) => {
          const c = client();
          const history = await bindPrincipal(user, async () => {
            const sid = await c.getOrCreateSession(null, user);
            for (const [i, content] of texts.entries()) {
              await c.addMessage(sid, { role: i % 2 ? "assistant" : "user", content }, noMem);
            }
            return c.getConversationHistory(sid);
          });
          expect(history.map((m) => m.content)).toEqual(texts);
        },
      ),
      runs,
    );
  });

  it("test_resume_an_existing_conversation", async () => {
    await fc.assert(
      fc.asyncProperty(id, id, async (user, conv) => {
        const c = client();
        await bindPrincipal(user, async () => {
          const first = await c.getOrCreateSession(null, user, conv);
          await c.addMessage(first, { role: "user", content: "Hi" }, noMem);
          const again = await c.getOrCreateSession(null, user, conv);
          const history = await c.getConversationHistory(again, 20);
          expect(again).toBe(first);
          expect(history.map((m) => m.content)).toEqual(["Hi"]);
        });
      }),
      runs,
    );
  });

  it("test_manual_cleanup", async () => {
    const c = client();
    await bindPrincipal("u1", async () => {
      const sid = await c.getOrCreateSession(null, "u1");
      expect(await c.deleteSession(sid)).toBe(true);
      expect(await c.getSessionMetadata(sid)).toBeNull();
    });
  });

  it("test_an_anonymous_session_needs_no_principal", async () => {
    const c = client();
    const sid = await c.getOrCreateSession();
    await c.addMessage(sid, { role: "user", content: "Hello" }, noMem);
    expect(await c.getConversationHistory(sid)).toHaveLength(1);
  });

  it("test_the_documented_refusal", async () => {
    const c = client(true);
    const sid = await bindPrincipal("u1", () => c.getOrCreateSession(null, "u1"));
    await expect(c.getConversationHistory(sid)).rejects.toThrow(SessionOwnershipError);
  });
});
