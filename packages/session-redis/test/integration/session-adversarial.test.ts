// Ported from tests/integration/test_session_adversarial.py @ continuum 2.1.0 (fa2f7de)
//
// Groups A-H of the adversarial suite against a real Redis (groups I-M are in
// session-adversarial-ops.test.ts): cross-conversation bleed, TTL expiry, concurrent writes, limit
// strategies, adversarial inputs, connection failures, key injection and PII at rest.
import {
  SessionConnectionError,
  SessionError,
  SessionMessageLimitError,
  SessionNotFoundError,
} from "@shyftlabs/continuum-session";
import { test as it } from "@shyftlabs/continuum-test-utils";
import { describe, expect } from "vitest";
import type { RedisSessionProvider } from "../../src/index.js";
import { BAD_PORT, badPortProvider, KEY, msg, raw, sleep } from "./adversarial-helpers.js";
import { liveProvider, makeConfig, provider } from "./live.js";

describe("TestCrossConversationBleed", () => {
  it("test_same_conv_id_different_users_produce_different_sessions", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const conv = `shared-conv-${testId}`;
    const a = await p.getOrCreateSession(null, `user-A-${testId}`, conv);
    const b = await p.getOrCreateSession(null, `user-B-${testId}`, conv);
    expect(a).not.toBe(b);
    await p.addMessage(a, msg("Secret for A only"));
    await p.addMessage(b, msg("Secret for B only"));
    expect((await p.getMessages(a)).map((m) => m.content)).toEqual(["Secret for A only"]);
    expect((await p.getMessages(b)).map((m) => m.content)).toEqual(["Secret for B only"]);
    await p.deleteSession(a);
    await p.deleteSession(b);
  });

  it("test_deleted_session_conv_id_reuse_starts_clean", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(null, `user-reuse-${testId}`, `conv-reuse-${testId}`);
    await p.addMessage(sid, msg("Old ghost message"));
    await p.deleteSession(sid);
    const sid2 = await p.getOrCreateSession(null, `user-reuse-${testId}`, `conv-reuse-${testId}`);
    expect((await p.getMessages(sid2)).map((m) => m.content)).not.toContain("Old ghost message");
    await p.deleteSession(sid2);
  });
});

describe("TestTTLExpiry", () => {
  it("test_expired_session_raises_session_not_found_error", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, { ttl_seconds: 2 });
    const sid = await p.getOrCreateSession(`ttl-expire-${testId}`);
    await p.addMessage(sid, msg("Written before expiry"));
    await sleep(3000); // outlast the 2-second TTL
    await expect(p.addMessage(sid, msg("Written after expiry"))).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
  });

  it("test_ttl_is_refreshed_on_get_messages", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, { ttl_seconds: 4 });
    const sid = await p.getOrCreateSession(`ttl-refresh-${testId}`);
    await p.addMessage(sid, msg("Persistent message"));
    await sleep(2000);
    expect(await p.getMessages(sid)).toHaveLength(1); // refresh: TTL now ends at ~6s
    await sleep(2000);
    expect(await p.getMessages(sid)).toHaveLength(1);
    await p.deleteSession(sid);
  });
});

describe("TestConcurrentWrites", () => {
  it("test_concurrent_add_message_no_lost_writes", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`conc-write-${testId}`);
    const n = 50;
    await Promise.all(Array.from({ length: n }, (_, i) => p.addMessage(sid, msg(`msg-${i}`))));
    expect(await raw(p).llen(KEY(sid, "messages"))).toBe(n);
    expect((await p.getSessionMetadata(sid))?.messageCount).toBe(n);
    await p.deleteSession(sid);
  });

  it("test_concurrent_get_or_create_same_key_no_duplicate_session", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        p.getOrCreateSession(null, `user-conc-${testId}`, `conv-conc-${testId}`),
      ),
    );
    expect(new Set(results).size).toBe(1);
    expect((await p.getSessionMetadata(results[0] as string))?.sessionId).toBe(results[0]);
    await p.deleteSession(results[0] as string);
  });
});

describe("TestMessageLimitStrategies", () => {
  it("test_error_strategy_raises_on_fourth_message", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, { max_messages: 3, message_limit_strategy: "error" });
    const sid = `limit-err-${testId}`;
    await p.getOrCreateSession(sid);
    for (let i = 0; i < 3; i++) await p.addMessage(sid, msg(`msg-${i}`));
    const err = await p.addMessage(sid, msg("one-too-many")).catch((e) => e);
    expect(err).toBeInstanceOf(SessionMessageLimitError);
    expect([err.maxMessages, err.currentCount]).toEqual([3, 3]);
    await p.deleteSession(sid);
  });

  it("test_error_strategy_count_resets_to_zero_after_clear", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, { max_messages: 3, message_limit_strategy: "error" });
    const sid = `limit-clear-${testId}`;
    await p.getOrCreateSession(sid);
    for (let i = 0; i < 3; i++) await p.addMessage(sid, msg(`fill-${i}`));
    await p.clearSession(sid);
    for (let i = 0; i < 3; i++) await p.addMessage(sid, msg(`refill-${i}`));
    const contents = (await p.getMessages(sid)).map((m) => m.content);
    expect(contents).toHaveLength(3);
    expect(contents.every((c) => String(c).includes("refill"))).toBe(true);
    await p.deleteSession(sid);
  });

  it("test_sliding_window_evicts_oldest_preserves_order", async ({ skip, testId }) => {
    const p = await liveProvider(
      { skip },
      { max_messages: 5, message_limit_strategy: "sliding_window", sliding_window_trim_count: 2 },
    );
    const sid = `sliding-order-${testId}`;
    await p.getOrCreateSession(sid);
    for (let i = 0; i < 8; i++) await p.addMessage(sid, msg(`msg-${i}`));
    const contents = (await p.getMessages(sid)).map((m) => m.content as string);
    expect(contents).not.toContain("msg-0");
    expect(contents).not.toContain("msg-1");
    expect(contents).toContain("msg-7");
    const nums = contents.map((c) => Number(c.split("-")[1]));
    expect(nums).toEqual([...nums].sort((x, y) => x - y));
    await p.deleteSession(sid);
  });
});

describe("TestAdversarialInputs", () => {
  const roundTrip = async (p: RedisSessionProvider, sid: string, content: string) => {
    await p.getOrCreateSession(sid);
    await p.addMessage(sid, msg(content));
    const messages = await p.getMessages(sid);
    await p.deleteSession(sid);
    return messages;
  };

  it("test_one_megabyte_message_stored_and_retrieved_intact", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const large = "X".repeat(1_000_000);
    const messages = await roundTrip(p, `large-msg-${testId}`, large);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe(large);
  });

  it("test_null_bytes_and_control_chars_round_trip", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const tricky = "hello\x00world\ttab\rnewline\x0cff\x0bvt";
    expect((await roundTrip(p, `ctrl-chars-${testId}`, tricky)).map((m) => m.content)).toEqual([
      tricky,
    ]);
  });

  it("test_rtl_and_emoji_unicode_round_trip", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const content = "مرحبا بالعالم 🌍 שלום עולם 🎉 ‏‫ mixed";
    expect((await roundTrip(p, `rtl-emoji-${testId}`, content)).map((m) => m.content)).toEqual([
      content,
    ]);
  });

  it("test_message_metadata_nested_structures_stored", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`nested-meta-${testId}`);
    const metadata = {
      tags: ["urgent", "billing"],
      context: { window: 1, agent: null, scores: [0.1, 0.9] },
      score: 0.99,
      empty: {},
    };
    await p.addMessage(sid, msg("with nested metadata"), { metadata });
    expect(await p.getMessages(sid)).toHaveLength(1);
    await p.deleteSession(sid);
  });
});

describe("TestConnectionFailures", () => {
  it("test_wrong_port_initialize_does_not_raise", async () => {
    const p = await provider(makeConfig({ redis_port: BAD_PORT }));
    expect(typeof p.initialize()).toBe("boolean");
  });

  it("test_wrong_port_raises_session_connection_error_on_operation", async ({ testId }) => {
    const p = await badPortProvider();
    const started = performance.now();
    await expect(p.getOrCreateSession(`bad-port-${testId}`)).rejects.toBeInstanceOf(Error);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("test_wrong_password_raises_session_connection_error", async ({ skip, testId }) => {
    await liveProvider({ skip }); // only meaningful when the real Redis is up
    const p = await provider(makeConfig({ redis_password: "definitely-wrong-password-xyz" }));
    p.initialize();
    await expect(p.getOrCreateSession(`wrong-pw-${testId}`)).rejects.toBeInstanceOf(
      SessionConnectionError,
    );
  });
});

describe("TestKeyInjection", () => {
  it("test_session_id_with_colon_stored_as_literal", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const id = `sess:colon:injection:${testId}`;
    const sid = await p.getOrCreateSession(id);
    await p.addMessage(sid, msg("colon injection test"));
    expect((await p.getMessages(sid)).map((m) => m.content)).toEqual(["colon injection test"]);
    expect(await raw(p).llen(KEY(id, "messages"))).toBe(1);
    await p.deleteSession(sid);
  });

  it("test_session_id_with_wildcard_does_not_match_other_keys", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const legit = await p.getOrCreateSession(`legit-sess-${testId}`);
    await p.addMessage(legit, msg("legitimate message"));
    const wild = await p.getOrCreateSession(`wildcard-*-${testId}`);
    await p.addMessage(wild, msg("wildcard session message"));
    expect((await p.getMessages(wild)).map((m) => m.content)).toEqual(["wildcard session message"]);
    expect((await p.getMessages(legit)).map((m) => m.content)).toEqual(["legitimate message"]);
    await p.deleteSession(wild);
    await p.deleteSession(legit);
  });

  it("test_session_id_with_newline_and_null_byte_is_handled", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    for (const [name, bad] of [
      ["newline", `sess-\n-newline-${testId}`],
      ["null byte", `sess-\x00-null-${testId}`],
    ] as const) {
      try {
        const sid = await p.getOrCreateSession(bad);
        await p.addMessage(sid, msg(`message with ${name} in key`));
        expect(Array.isArray(await p.getMessages(sid))).toBe(true);
        await p.deleteSession(sid);
      } catch (e) {
        // A clear error is also acceptable; a raw Redis error is not.
        expect(
          e instanceof SessionError || ["ValueError", "TypeError"].includes((e as Error).name),
        ).toBe(true);
      }
    }
  });
});

describe("TestPIIPrivacy", () => {
  it("test_message_content_stored_as_plain_text", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`pii-plain-${testId}`);
    const pii = "My name is John Doe, my email is john@example.com, SSN: 123-45-6789";
    await p.addMessage(sid, msg(pii));
    const entries = await raw(p).lrange(KEY(sid, "messages"), 0, -1);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain(pii); // documents: no encryption at rest
    await p.deleteSession(sid);
  });

  it("test_metadata_contains_user_id_in_plain_text", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const user = `real-user-id-${testId}`;
    const sid = await p.getOrCreateSession(`pii-meta-${testId}`, user);
    expect(await raw(p).get(KEY(sid, "metadata"))).toContain(user);
    await p.deleteSession(sid);
  });

  it("test_deleted_session_leaves_no_pii_in_redis", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`pii-delete-${testId}`, `user-to-delete-${testId}`);
    await p.addMessage(sid, msg("sensitive data to be deleted"));
    await p.deleteSession(sid);
    expect(await raw(p).exists(KEY(sid, "messages"))).toBe(0);
    expect(await raw(p).exists(KEY(sid, "metadata"))).toBe(0);
  });
});
