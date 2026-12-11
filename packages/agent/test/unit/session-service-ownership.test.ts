// Ported from tests/unit/test_session_service_ownership.py @ continuum 2.1.0 (fa2f7de)
// An ownership refusal reaches the caller instead of being logged and swallowed: swallowed, a
// refused write looks exactly like a successful one. Infrastructure failures (connection errors,
// a missing session) still degrade to a warning and an empty result. Session ids, namespaces and
// values are generated.
import { PyDateTime } from "@shyftlabs/continuum-core";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import {
  SessionConnectionError,
  SessionMetadata,
  SessionNotFoundError,
  SessionOwnershipError,
} from "@shyftlabs/continuum-session";
import { ToolContextState } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type BaseAgent, SessionService } from "../../src/index.js";
import { agentWith, ident, runs, sessionClient, text } from "./services-fakes.js";

const sid = fc.stringMatching(/^[a-z0-9-]{1,16}$/);
const ownership = (s: string) => new SessionOwnershipError("refused", { sessionId: s });
const service = (failure?: unknown) =>
  new SessionService({ sessionClient: sessionClient(failure) });

/** Arguments for one completed turn, in saveMessages' real shape. */
const saveArgs = (s: string): [BaseAgent, Record<string, unknown>[], number, string] => [
  agentWith({}, null, { storeMemories: false }, "a"),
  [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ],
  0,
  s,
];

describe("TestOwnershipErrorsPropagate", () => {
  it("test_load_tool_context_state_reraises", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        await expect(service(ownership(s)).loadToolContextState(s)).rejects.toThrow(
          SessionOwnershipError,
        );
      }),
      runs,
    );
  });

  /** The state must carry something: an empty state returns before the store is touched. */
  it("test_save_tool_context_state_reraises", async () => {
    await fc.assert(
      fc.asyncProperty(sid, ident, text, async (s, ns, value) => {
        const state = new ToolContextState();
        state.set(ns, "session_id", value);
        await expect(service(ownership(s)).saveToolContextState(s, state)).rejects.toThrow(
          SessionOwnershipError,
        );
      }),
      runs,
    );
  });

  it("test_get_conversation_history_reraises", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        await expect(service(ownership(s)).getConversationHistory(s)).rejects.toThrow(
          SessionOwnershipError,
        );
      }),
      runs,
    );
  });

  /** Swallowed here, a refused write looks exactly like a successful one to the caller. */
  it("test_save_messages_reraises", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        await expect(service(ownership(s)).saveMessages(...saveArgs(s))).rejects.toThrow(
          SessionOwnershipError,
        );
      }),
      runs,
    );
  });
});

/** The broad handler stays for everything else. */
describe("TestInfrastructureFailuresStillDegrade", () => {
  const down = new SessionConnectionError("redis down");

  it("test_a_connection_error_still_degrades_on_load", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        const state = await service(down).loadToolContextState(s);
        expect(state.getAllNamespaces()).toEqual([]);
      }),
      runs,
    );
  });

  it("test_a_connection_error_still_degrades_on_history", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        expect(await service(down).getConversationHistory(s)).toEqual([]);
      }),
      runs,
    );
  });

  it("test_a_connection_error_still_degrades_on_save", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        await expect(service(down).saveMessages(...saveArgs(s))).resolves.toBeUndefined();
      }),
      runs,
    );
  });

  /** SessionNotFoundError keeps its existing guidance branch. */
  it("test_a_missing_session_still_degrades", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        const gone = new SessionNotFoundError("gone", { sessionId: s });
        await expect(service(gone).saveMessages(...saveArgs(s))).resolves.toBeUndefined();
      }),
      runs,
    );
  });

  it("test_a_missing_session_still_degrades_on_history", async () => {
    await fc.assert(
      fc.asyncProperty(sid, async (s) => {
        const gone = new SessionNotFoundError("gone", { sessionId: s });
        expect(await service(gone).getConversationHistory(s)).toEqual([]);
      }),
      runs,
    );
  });
});

describe("TestHappyPathUnaffected", () => {
  it("test_history_is_returned_when_the_store_allows_it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(text, { maxLength: 5 }), async (contents) => {
        const sc = sessionClient();
        sc.getConversationHistory.mockResolvedValue(
          contents.map((c) => ChatMessage.parse({ role: "user", content: c })),
        );
        const history = await new SessionService({ sessionClient: sc }).getConversationHistory(
          "sess-1",
        );
        expect(history.map((m) => m.content)).toEqual(contents);
      }),
      runs,
    );
  });

  it("test_tool_context_is_loaded_when_the_store_allows_it", async () => {
    await fc.assert(
      fc.asyncProperty(ident, text, async (ns, value) => {
        const sc = sessionClient();
        const now = PyDateTime.now();
        sc.getSessionMetadata.mockResolvedValue(
          new SessionMetadata({
            sessionId: "sess-1",
            createdAt: now,
            lastAccessedAt: now,
            custom: { tool_context: { variables: { [ns]: { session_id: value } }, metadata: {} } },
          }),
        );
        const state = await new SessionService({ sessionClient: sc }).loadToolContextState(
          "sess-1",
        );
        expect(state.get(ns, "session_id")).toBe(value);
      }),
      runs,
    );
  });
});
