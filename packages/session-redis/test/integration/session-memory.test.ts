// Ported from tests/integration/test_session_memory.py @ continuum 2.1.0 (fa2f7de)
//
// SessionClient over a real Redis: CRUD, chronological order, turn-based limits, isolation and
// message content. Skips when Redis is not reachable (see live.ts).

import { type ChatMessage, SessionClient } from "@shyftlabs/continuum-session";
import { test as it } from "@shyftlabs/continuum-test-utils";
import { describe, expect, onTestFinished } from "vitest";
import { liveProvider, makeConfig } from "./live.js";

// Python's TrackedSession fixture: a live client whose sessions are deleted after the test.
async function sessionClient(ctx: { skip(note?: string): never }) {
  const cfg = { require_principal: false, hash_session_ids: false } as const;
  const provider = await liveProvider(ctx, cfg);
  const inner = new SessionClient({ sessionConfig: makeConfig(cfg), provider });
  const created: string[] = [];
  onTestFinished(async () => {
    for (const sid of created) await inner.deleteSession(sid).catch(() => undefined);
  });
  return {
    inner,
    async create(userId: string): Promise<string> {
      const sid = await inner.getOrCreateSession(`sess-${crypto.randomUUID().slice(0, 8)}`, userId);
      created.push(sid);
      return sid;
    },
    add: (sid: string, message: ChatMessage) =>
      inner.addMessage(sid, message, { storeInMemory: false }),
    history: (sid: string, limit: number | null = null) => inner.getConversationHistory(sid, limit),
  };
}

const user = (content: string): ChatMessage => ({ role: "user", content });

describe("TestSessionCRUD", () => {
  it("test_create_session_returns_id", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    expect((await sc.create("user-crud-1")).length).toBeGreaterThan(0);
  });

  it("test_session_metadata_stored", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-meta-1");
    const meta = await sc.inner.getSessionMetadata(sid);
    expect(meta?.userId).toBe("user-meta-1");
    expect(meta?.agentId).toBeNull();
    expect(meta?.messageCount).toBeGreaterThanOrEqual(0);
    if (!meta) return;
    meta.agentId = "agent-meta-1";
    await sc.inner.updateSessionMetadata(sid, meta);
    expect((await sc.inner.getSessionMetadata(sid))?.agentId).toBe("agent-meta-1");
  });

  it("test_add_and_retrieve_messages", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-msg-1");
    await sc.add(sid, user("Hello!"));
    await sc.add(sid, { role: "assistant", content: "Hi there!" });
    const contents = (await sc.history(sid)).map((m) => m.content);
    expect(contents).toContain("Hello!");
    expect(contents).toContain("Hi there!");
  });

  it("test_clear_session_removes_messages", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-clear-1");
    await sc.add(sid, user("Important message"));
    expect((await sc.history(sid)).length).toBeGreaterThanOrEqual(1);
    await sc.inner.clearSession(sid);
    expect(await sc.history(sid)).toHaveLength(0);
    expect(await sc.inner.getSessionMetadata(sid)).not.toBeNull();
  });

  it("test_delete_session_removes_everything", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-del-1");
    await sc.add(sid, user("Will be deleted"));
    await sc.inner.deleteSession(sid);
    expect(await sc.inner.getSessionMetadata(sid)).toBeNull();
  });
});

describe("TestConversationHistory", () => {
  it("test_messages_in_chronological_order", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-order-1");
    for (let i = 0; i < 5; i++) {
      await sc.add(sid, { role: i % 2 === 0 ? "user" : "assistant", content: `Message ${i}` });
    }
    expect((await sc.history(sid)).map((m) => m.content)).toEqual(
      Array.from({ length: 5 }, (_, i) => `Message ${i}`),
    );
  });

  it("test_history_limit_returns_latest", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-limit-1");
    for (let i = 0; i < 10; i++) await sc.add(sid, user(`Msg-${i}`));
    // limit counts turns: 3 turns -> the 6 most recent raw messages.
    expect((await sc.history(sid, 3)).map((m) => m.content)).toEqual(
      Array.from({ length: 6 }, (_, i) => `Msg-${i + 4}`),
    );
  });

  it("test_many_messages_sliding_window", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-sliding-1");
    for (let i = 0; i < 50; i++) {
      await sc.add(sid, { role: i % 2 === 0 ? "user" : "assistant", content: `Turn-${i}` });
    }
    const history = await sc.history(sid, 10);
    expect(history).toHaveLength(20);
    expect(history[0]?.content).toBe("Turn-30");
    expect(history.at(-1)?.content).toBe("Turn-49");
  });
});

describe("TestSessionIsolation", () => {
  it("test_different_sessions_have_different_histories", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const a = await sc.create("user-iso-a");
    const b = await sc.create("user-iso-b");
    await sc.add(a, user("Session A only"));
    await sc.add(b, user("Session B only"));
    expect((await sc.history(a)).map((m) => m.content)).toEqual(["Session A only"]);
    expect((await sc.history(b)).map((m) => m.content)).toEqual(["Session B only"]);
  });

  it("test_same_user_different_sessions_isolated", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const one = await sc.create("user-multi-sess");
    const two = await sc.create("user-multi-sess");
    await sc.add(one, user("Talking to agent 1"));
    await sc.add(two, user("Talking to agent 2"));
    expect((await sc.history(one))[0]?.content).toBe("Talking to agent 1");
    expect((await sc.history(two))[0]?.content).toBe("Talking to agent 2");
  });
});

describe("TestMessageTypes", () => {
  it("test_all_roles_stored", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-roles-1");
    await sc.add(sid, user("Question"));
    await sc.add(sid, { role: "assistant", content: "Answer" });
    const roles = (await sc.history(sid)).map((m) => m.role);
    expect(roles).toContain("user");
    expect(roles).toContain("assistant");
  });

  it("test_long_message_content", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-long-1");
    await sc.add(sid, user("A".repeat(10000)));
    expect((await sc.history(sid)).at(-1)?.content).toHaveLength(10000);
  });

  it("test_unicode_messages", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-unicode-1");
    const text = "こんにちは世界 🌍 Привет мир 你好世界";
    await sc.add(sid, user(text));
    expect((await sc.history(sid)).at(-1)?.content).toBe(text);
  });

  it("test_empty_content_message", async ({ skip }) => {
    const sc = await sessionClient({ skip });
    const sid = await sc.create("user-empty-1");
    await sc.add(sid, user(""));
    expect(Array.isArray(await sc.history(sid))).toBe(true);
  });
});
