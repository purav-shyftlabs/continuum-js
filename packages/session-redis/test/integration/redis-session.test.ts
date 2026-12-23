// Ported from tests/integration/test_redis_session.py @ continuum 2.1.0 (fa2f7de)
//
// RedisSessionProvider against a real Redis: create, add/retrieve, metadata, malformed list entries
// skipped, sliding window. Skips when Redis is not reachable (see live.ts).
import { test as it } from "@shyftlabs/continuum-test-utils";
import { describe, expect } from "vitest";
import { liveProvider } from "./live.js";

const base = {
  ttl_seconds: 300,
  max_messages: 100,
  message_limit_strategy: "sliding_window",
} as const;

describe("TestRedisSessionIntegration", () => {
  it("test_create_and_get_session", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, base);
    const sid = await p.getOrCreateSession(`test-sess-${testId}`, "user-1");
    expect(sid).toBe(`test-sess-${testId}`);
    await p.deleteSession(sid);
  });

  it("test_add_and_retrieve_messages", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, base);
    const sid = await p.getOrCreateSession(`msg-sess-${testId}`);
    await p.addMessage(sid, { role: "user", content: "Hello" });
    await p.addMessage(sid, { role: "assistant", content: "Hi there!" });
    const messages = await p.getMessages(sid);
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "Hello"],
      ["assistant", "Hi there!"],
    ]);
    await p.deleteSession(sid);
  });

  it("test_session_metadata_persistence", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, base);
    const sid = await p.getOrCreateSession(`meta-sess-${testId}`, "user-meta");
    const metadata = await p.getSessionMetadata(sid);
    expect(metadata?.sessionId).toBe(`meta-sess-${testId}`);
    expect(metadata?.userId).toBe("user-meta");
    await p.deleteSession(sid);
  });

  it("test_malformed_json_in_messages_skipped", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, base);
    const sid = `corrupt-sess-${testId}`;
    await p.getOrCreateSession(sid);
    await p.addMessage(sid, { role: "user", content: "Valid message" });
    // Inject corrupt JSON directly into the list.
    const client = (
      p._redis as unknown as { client: { rpush(k: string, v: string): Promise<number> } }
    ).client;
    await client.rpush(`orchestrator:session:${sid}:messages`, "THIS IS NOT JSON {{{");
    await p.addMessage(sid, { role: "assistant", content: "Also valid" });
    const messages = await p.getMessages(sid);
    expect(messages.map((m) => m.content)).toEqual(["Valid message", "Also valid"]);
    await p.deleteSession(sid);
  });

  it("test_sliding_window_trims_oldest", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, base);
    p.config.max_messages = 5;
    p.config.message_limit_strategy = "sliding_window";
    p.config.sliding_window_trim_count = 2;
    const sid = `sliding-sess-${testId}`;
    await p.getOrCreateSession(sid);
    for (let i = 0; i < 7; i++) await p.addMessage(sid, { role: "user", content: `Message ${i}` });
    const messages = await p.getMessages(sid);
    expect(messages.length).toBeLessThanOrEqual(7);
    expect(messages.some((m) => String(m.content).includes("Message 6"))).toBe(true);
    await p.deleteSession(sid);
  });
});
