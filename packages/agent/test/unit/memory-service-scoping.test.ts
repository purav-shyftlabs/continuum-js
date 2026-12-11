// Ported from tests/unit/test_memory_service_scoping.py @ continuum 2.1.0 (fa2f7de)
// MemoryService.retrieveMemories passes the identifier its isolation mode needs to search():
// user -> user id; agent -> the session's agent_id (falling back to agent.name); conversation ->
// conversation id (warning when missing). Ids, agent names and limits are generated.
import { PyDateTime } from "@shyftlabs/continuum-core";
import { SessionMetadata } from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createRunContext, MemoryService } from "../../src/index.js";
import {
  agentWith,
  ident,
  memoryClient,
  runs,
  searchOptions,
  sessionClient,
  warningsOf,
} from "./services-fakes.js";

const id = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,15}$/);
const agent = (searchMemories = true, searchLimit = 5, name = "scoping-agent") =>
  agentWith({}, null, { searchMemories, searchLimit }, name);
const metadataWith = (agentId: string | null) =>
  new SessionMetadata({
    sessionId: "sess-1",
    agentId,
    createdAt: PyDateTime.now(),
    lastAccessedAt: PyDateTime.now(),
  });

describe("TestUserIsolation", () => {
  it("test_passes_user_id_to_search", async () => {
    await fc.assert(
      fc.asyncProperty(id, fc.integer({ min: 1, max: 50 }), async (userId, limit) => {
        const mc = memoryClient("user");
        await new MemoryService({ memoryClient: mc }).retrieveMemories(
          agent(true, limit),
          "query",
          createRunContext({ userId }),
        );
        expect(mc.search).toHaveBeenCalledOnce();
        expect(searchOptions(mc)).toEqual({ userId, agentId: null, conversationId: null, limit });
      }),
      runs,
    );
  });

  it("test_passes_none_agent_id", async () => {
    await fc.assert(
      fc.asyncProperty(id, async (userId) => {
        const mc = memoryClient("user");
        await new MemoryService({ memoryClient: mc }).retrieveMemories(
          agent(),
          "query",
          createRunContext({ userId }),
        );
        expect(searchOptions(mc).agentId).toBeNull();
      }),
      runs,
    );
  });
});

describe("TestAgentIsolation", () => {
  it("test_falls_back_to_agent_name_without_session", async () => {
    await fc.assert(
      fc.asyncProperty(ident, id, async (name, userId) => {
        const mc = memoryClient("agent");
        await new MemoryService({ memoryClient: mc }).retrieveMemories(
          agent(true, 5, name),
          "query",
          createRunContext({ userId }),
        );
        expect(searchOptions(mc).agentId).toBe(name);
        expect(searchOptions(mc).userId).toBeNull();
      }),
      runs,
    );
  });

  it("test_uses_session_metadata_agent_id_when_available", async () => {
    await fc.assert(
      fc.asyncProperty(ident, id, async (stored, sessionId) => {
        const mc = memoryClient("agent");
        const sc = sessionClient();
        sc.getSessionMetadata.mockResolvedValue(metadataWith(stored));
        await new MemoryService({ memoryClient: mc, sessionClient: sc }).retrieveMemories(
          agent(),
          "query",
          createRunContext({ sessionId }),
        );
        expect(sc.getSessionMetadata).toHaveBeenCalledWith(sessionId);
        expect(searchOptions(mc).agentId).toBe(stored);
      }),
      runs,
    );
  });

  it("test_falls_back_to_agent_name_when_metadata_has_no_agent_id", async () => {
    await fc.assert(
      fc.asyncProperty(ident, id, async (name, sessionId) => {
        const mc = memoryClient("agent");
        const sc = sessionClient();
        sc.getSessionMetadata.mockResolvedValue(metadataWith(null));
        await new MemoryService({ memoryClient: mc, sessionClient: sc }).retrieveMemories(
          agent(true, 5, name),
          "query",
          createRunContext({ sessionId }),
        );
        expect(searchOptions(mc).agentId).toBe(name);
      }),
      runs,
    );
  });
});

describe("TestConversationIsolation", () => {
  it("test_passes_conversation_id_to_search", async () => {
    await fc.assert(
      fc.asyncProperty(id, async (conversationId) => {
        const mc = memoryClient("conversation");
        await new MemoryService({ memoryClient: mc }).retrieveMemories(
          agent(),
          "query",
          createRunContext({ conversationId }),
        );
        expect(searchOptions(mc)).toMatchObject({ conversationId, userId: null, agentId: null });
      }),
      runs,
    );
  });

  it("test_warns_when_conversation_id_is_none", async () => {
    const warnings = warningsOf("continuum.agent.services.memory_service");
    await new MemoryService({ memoryClient: memoryClient("conversation") }).retrieveMemories(
      agent(),
      "query",
      createRunContext(),
    );
    expect(warnings().join(" ")).toContain("conversation_id");
  });

  it("test_search_still_called_when_conversation_id_missing", async () => {
    await fc.assert(
      fc.asyncProperty(id, async (userId) => {
        const mc = memoryClient("conversation");
        await new MemoryService({ memoryClient: mc }).retrieveMemories(
          agent(),
          "query",
          createRunContext({ userId }),
        );
        expect(mc.search).toHaveBeenCalledOnce();
        expect(searchOptions(mc).conversationId).toBeNull();
      }),
      runs,
    );
  });
});

describe("TestSkipWhenDisabled", () => {
  it("test_returns_empty_when_search_memories_false", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("user", "agent", "conversation", "shared"),
        async (isolation) => {
          const mc = memoryClient(isolation);
          const out = await new MemoryService({ memoryClient: mc }).retrieveMemories(
            agent(false),
            "query",
            createRunContext({ userId: "user-1" }),
          );
          expect(out).toEqual([]);
          expect(mc.search).not.toHaveBeenCalled();
        },
      ),
      runs,
    );
  });

  it("test_returns_empty_when_no_memory_client", async () => {
    await fc.assert(
      fc.asyncProperty(id, async (userId) => {
        const out = await new MemoryService().retrieveMemories(
          agent(),
          "query",
          createRunContext({ userId }),
        );
        expect(out).toEqual([]);
      }),
      runs,
    );
  });
});
