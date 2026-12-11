// Ported from tests/unit/test_session_service_refactor.py @ continuum 2.1.0 (fa2f7de)
// SessionService.saveMessages persists the turn's messages from `userMessageIndex` on: user
// messages and final assistant answers only, the tool summary on the assistant message, and a
// placeholder instead of an answer the `session` policy denies. Messages, labels and ids are
// generated.
import { AccessPolicy, PolicyStore } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentConfig, AgentMemoryConfig, BaseAgent, SessionService } from "../../src/index.js";
import { label, runs, sessionClient, text } from "./services-fakes.js";

type Msg = Record<string, unknown>;

function makeAgent(storeMemories = false, policyStore: PolicyStore | null = null): BaseAgent {
  return new BaseAgent({
    name: "agent-a",
    instructions: "test",
    config: new AgentConfig(),
    memoryConfig: new AgentMemoryConfig({ storeMemories }),
    policyStore,
  });
}

function agentWithSessionDeny(l: string, denySession = true): BaseAgent {
  const store = new PolicyStore();
  if (denySession) {
    store.addPolicy(
      new AccessPolicy({
        name: "phi-never-short-term",
        subjects: [l],
        resources: ["session"],
        effect: "deny",
      }),
    );
  }
  return makeAgent(false, store);
}

const msgs = (...pairs: [string, string | null][]): Msg[] =>
  pairs.map(([role, content]) => ({ role, content }));

function service() {
  const sc = sessionClient();
  return { svc: new SessionService({ sessionClient: sc }), sc };
}

/** The messages passed to addMessage, in order. */
const saved = (sc: ReturnType<typeof sessionClient>) =>
  sc.addMessage.mock.calls.map((c) => c[1] as { role: string; content: string | null });
const optionsOf = (sc: ReturnType<typeof sessionClient>) =>
  sc.addMessage.mock.calls.map((c) => c[2] as Record<string, unknown>);
const persisted = (sc: ReturnType<typeof sessionClient>) =>
  Object.fromEntries(saved(sc).map((m) => [m.role, m.content]));

describe("TestShortTermSessionGate", () => {
  it("test_tainted_run_persists_placeholder_not_answer", async () => {
    await fc.assert(
      fc.asyncProperty(label, text, text, async (l, question, answer) => {
        const { svc, sc } = service();
        await svc.saveMessages(
          agentWithSessionDeny(l),
          msgs(["user", question], ["assistant", answer]),
          0,
          "s1",
          {
            dataLabels: new Set([l]),
          },
        );
        const p = persisted(sc);
        expect(p.assistant).not.toBe(answer);
        expect(p.assistant).toContain("sensitive");
        // Written for the model that re-reads it: no policy name, no jargon.
        expect(p.assistant).not.toContain("phi-never-short-term");
        expect(p.assistant).not.toContain("short-term memory");
        expect(p.user).toBe(question);
      }),
      runs,
    );
  });

  it("test_clean_run_persists_real_answer", async () => {
    await fc.assert(
      fc.asyncProperty(label, text, text, async (l, q, answer) => {
        const { svc, sc } = service();
        await svc.saveMessages(
          agentWithSessionDeny(l),
          msgs(["user", q], ["assistant", answer]),
          0,
          "s1",
          {
            dataLabels: new Set(),
          },
        );
        expect(persisted(sc).assistant).toBe(answer);
      }),
      runs,
    );
  });

  it("test_tainted_but_no_session_policy_persists_real_answer", async () => {
    await fc.assert(
      fc.asyncProperty(label, text, async (l, answer) => {
        const { svc, sc } = service();
        await svc.saveMessages(
          agentWithSessionDeny(l, false),
          msgs(["user", "q"], ["assistant", answer]),
          0,
          "s1",
          {
            dataLabels: new Set([l]),
          },
        );
        expect(persisted(sc).assistant).toBe(answer);
      }),
      runs,
    );
  });
});

describe("TestUserMessageIndexFiltering", () => {
  it("test_saves_only_messages_after_index", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(text, { minLength: 1, maxLength: 4 }),
        text,
        text,
        async (systems, q, a) => {
          const { svc, sc } = service();
          const messages = [
            ...systems.map((s) => ({ role: "system", content: s })),
            ...msgs(["user", q], ["assistant", a]),
          ];
          await svc.saveMessages(makeAgent(), messages, systems.length, "s1");
          expect(saved(sc).map((m) => m.role)).toEqual(["user", "assistant"]);
        },
      ),
      runs,
    );
  });

  it("test_index_zero_saves_all_non_system", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.constantFrom("user", "assistant"), text), { maxLength: 6 }),
        async (pairs) => {
          const { svc, sc } = service();
          await svc.saveMessages(makeAgent(), msgs(...pairs), 0, "s1");
          expect(sc.addMessage).toHaveBeenCalledTimes(pairs.length);
        },
      ),
      runs,
    );
  });

  it("test_index_beyond_list_saves_nothing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(text, { maxLength: 4 }), fc.nat(5), async (contents, extra) => {
        const { svc, sc } = service();
        const messages = contents.map((c) => ({ role: "user", content: c }));
        await svc.saveMessages(makeAgent(), messages, messages.length + extra, "s1");
        expect(sc.addMessage).not.toHaveBeenCalled();
      }),
      runs,
    );
  });
});

describe("TestMessageTypeFiltering", () => {
  it("test_skips_system_messages", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, text, async (s, q, a) => {
        const { svc, sc } = service();
        await svc.saveMessages(
          makeAgent(),
          msgs(["system", s], ["user", q], ["assistant", a]),
          0,
          "s1",
        );
        expect(saved(sc).map((m) => m.role)).not.toContain("system");
      }),
      runs,
    );
  });

  const toolTurn = (q: string, result: string, final: string): Msg[] => [
    { role: "user", content: q },
    { role: "assistant", content: null, tool_calls: [{ id: "tc1" }] },
    { role: "tool", tool_call_id: "tc1", content: result },
    { role: "assistant", content: final },
  ];

  it("test_skips_tool_messages", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, text, async (q, r, f) => {
        const { svc, sc } = service();
        await svc.saveMessages(makeAgent(), toolTurn(q, r, f), 0, "s1");
        expect(saved(sc).map((m) => m.role)).not.toContain("tool");
      }),
      runs,
    );
  });

  it("test_skips_intermediate_assistant_with_tool_calls", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, text, async (q, r, f) => {
        const { svc, sc } = service();
        await svc.saveMessages(makeAgent(), toolTurn(q, r, f), 0, "s1");
        const contents = saved(sc).map((m) => m.content);
        expect(contents).toContain(f);
        expect(contents).not.toContain(null);
      }),
      runs,
    );
  });

  it("test_saves_final_assistant_without_tool_calls", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, async (q, a) => {
        const { svc, sc } = service();
        await svc.saveMessages(makeAgent(), msgs(["user", q], ["assistant", a]), 0, "s1");
        expect(saved(sc).map((m) => m.content)).toContain(a);
      }),
      runs,
    );
  });
});

describe("TestToolExecutionSummary", () => {
  it("test_summary_attached_to_assistant_message_metadata", async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat(9), fc.nat(5000), async (count, latency) => {
        const { svc, sc } = service();
        const summary = { tool_count: count, latency_ms: latency };
        await svc.saveMessages(makeAgent(), msgs(["user", "q"], ["assistant", "done"]), 0, "s1", {
          toolExecutionSummary: summary,
        });
        const byRole = Object.fromEntries(saved(sc).map((m, i) => [m.role, optionsOf(sc)[i]]));
        expect(byRole.assistant?.metadata).toMatchObject({ tool_execution_summary: summary });
        expect(byRole.user?.metadata).toEqual({ run_id: "s1", session_id: "s1" });
      }),
      runs,
    );
  });

  it("test_no_summary_when_not_provided", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, async (q, a) => {
        const { svc, sc } = service();
        await svc.saveMessages(makeAgent(), msgs(["user", q], ["assistant", a]), 0, "s1");
        for (const o of optionsOf(sc))
          expect(o.metadata).not.toHaveProperty("tool_execution_summary");
      }),
      runs,
    );
  });
});

describe("TestSessionDisabled", () => {
  it("test_noop_when_session_disabled", async () => {
    const sc = sessionClient(undefined, false);
    await new SessionService({ sessionClient: sc }).saveMessages(
      makeAgent(),
      msgs(["user", "q"]),
      0,
      "s1",
    );
    expect(sc.addMessage).not.toHaveBeenCalled();
  });

  it("test_noop_when_no_session_client", async () => {
    await expect(
      new SessionService().saveMessages(makeAgent(), msgs(["user", "q"]), 0, "s1"),
    ).resolves.toBeUndefined();
  });
});

describe("TestHistoryDefaultLimit", () => {
  it("test_get_conversation_history_default_limit_is_20", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z0-9-]{1,16}$/), async (sid) => {
        const sc = sessionClient();
        await new SessionService({ sessionClient: sc }).getConversationHistory(sid);
        expect(sc.getConversationHistory).toHaveBeenCalledExactlyOnceWith(sid, 20);
      }),
      runs,
    );
  });

  it("test_get_conversation_history_custom_limit", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 200 }), async (limit) => {
        const sc = sessionClient();
        await new SessionService({ sessionClient: sc }).getConversationHistory("sess-1", limit);
        expect(sc.getConversationHistory).toHaveBeenCalledExactlyOnceWith("sess-1", limit);
      }),
      runs,
    );
  });
});
