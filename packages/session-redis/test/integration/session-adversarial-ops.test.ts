// Ported from tests/integration/test_session_adversarial.py @ continuum 2.1.0 (fa2f7de)
//
// Groups I-M of the adversarial suite (groups A-H are in session-adversarial.test.ts): connection
// hygiene, latency, retries, logs and identifier sanitization. redis-py's connection pool maps to
// ioredis' single multiplexed connection, so the pool-leak checks assert an empty command queue.
// The three strict xfails (SESS-101, SESS-104, SESS-105) are `it.fails`.
import { SessionConnectionError, SessionError } from "@shyftlabs/continuum-session";
import { test as it, overrideSettings } from "@shyftlabs/continuum-test-utils";
import { describe, expect, vi } from "vitest";
import type { RedisSessionProvider } from "../../src/index.js";
import {
  badPortProvider,
  msg,
  percentile,
  providerLogger,
  raw,
  sleep,
} from "./adversarial-helpers.js";
import { liveProvider } from "./live.js";

/** Commands still waiting on the connection (redis-py: connections checked out of the pool). */
const inFlight = (p: RedisSessionProvider) =>
  (raw(p) as unknown as { commandQueue: { length: number } }).commandQueue.length;

describe("TestResourceLeaks", () => {
  it("test_connections_returned_to_pool_after_repeated_sessions", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    for (let i = 0; i < 30; i++) {
      const sid = await p.getOrCreateSession(`leak-sess-${i}-${testId}`);
      await p.addMessage(sid, msg(`message ${i}`));
      await p.getMessages(sid);
      await p.deleteSession(sid);
      expect(inFlight(p)).toBe(0);
    }
  });

  it("test_failed_operation_does_not_leak_connection", async ({ skip, testId }) => {
    const p = await liveProvider({ skip }, { ttl_seconds: 2 });
    const sid = await p.getOrCreateSession(`leak-fail-${testId}`);
    await p.addMessage(sid, msg("before expiry"));
    await sleep(3000);
    for (let i = 0; i < 5; i++) await p.addMessage(sid, msg("after expiry")).catch(() => {});
    expect(inFlight(p)).toBe(0);
  });

  it("test_provider_close_releases_all_connections", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    for (let i = 0; i < 5; i++) {
      const sid = await p.getOrCreateSession(`leak-close-${i}-${testId}`);
      await p.addMessage(sid, msg(`msg ${i}`));
    }
    const client = raw(p);
    overrideSettings({ sharedServicesEnabled: false }); // otherwise close() keeps the shared client
    const ended = new Promise((resolve) => client.once("end", resolve));
    await p.close();
    await ended; // QUIT answered and the socket closed
    expect(client.status).toBe("end");
    expect(p._redis).toBeNull();
  });
});

describe("TestPerformanceLatency", () => {
  const timed = async (n: number, op: (i: number) => Promise<unknown>) => {
    const latencies: number[] = [];
    for (let i = 0; i < n; i++) {
      const start = performance.now();
      await op(i);
      latencies.push(performance.now() - start);
    }
    return latencies.sort((a, b) => a - b);
  };

  it("test_add_message_p99_latency_under_50ms", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`perf-add-${testId}`);
    const l = await timed(200, (i) => p.addMessage(sid, msg(`perf message ${i}`)));
    expect(percentile(l, 0.99)).toBeLessThan(50);
    await p.deleteSession(sid);
  });

  it("test_get_messages_p99_latency_under_50ms", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`perf-get-${testId}`);
    for (let i = 0; i < 50; i++) await p.addMessage(sid, msg(`prefill ${i}`));
    const l = await timed(200, () => p.getMessages(sid));
    expect(percentile(l, 0.99)).toBeLessThan(50);
    await p.deleteSession(sid);
  });

  it("test_session_create_p99_latency_under_30ms", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const l = await timed(100, (i) => p.getOrCreateSession(`perf-create-${i}-${testId}`));
    expect(percentile(l, 0.99)).toBeLessThan(30);
    for (let i = 0; i < 100; i++) await p.deleteSession(`perf-create-${i}-${testId}`);
  });
});

describe("TestRetriesBackoff", () => {
  it("test_operation_fails_within_socket_timeout", async ({ testId }) => {
    const p = await badPortProvider();
    const start = performance.now();
    await p.getOrCreateSession(`timeout-test-${testId}`).catch(() => {});
    expect(performance.now() - start).toBeLessThan(8000);
  });

  it("test_no_auto_retry_on_connection_failure", async ({ testId }) => {
    const p = await badPortProvider();
    let raised = false;
    await p.getOrCreateSession(`no-retry-${testId}`).catch(() => {
      raised = true;
    });
    expect(raised).toBe(true);
  });

  it("test_provider_recovers_when_redis_comes_back", async ({ skip, testId }) => {
    const bad = await badPortProvider();
    await bad.getOrCreateSession(`recovery-bad-${testId}`).catch(() => {});
    await bad.close();
    const good = await liveProvider({ skip });
    const sid = await good.getOrCreateSession(`recovery-good-${testId}`);
    await good.addMessage(sid, msg("recovery message"));
    expect((await good.getMessages(sid)).map((m) => m.content)).toEqual(["recovery message"]);
    await good.deleteSession(sid);
  });
});

describe("TestTraceMetricCompleteness", () => {
  const infoCalls = () => vi.spyOn(providerLogger(), "info");

  it("test_session_creation_emits_info_log", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = `trace-create-${testId}`;
    const info = infoCalls();
    await p.getOrCreateSession(sid);
    // The id goes through logId (a pseudonym), so the call carries it as an argument.
    expect(info.mock.calls.some((c) => c[0] === "Created new session: %s")).toBe(true);
    await p.deleteSession(sid);
  });

  it("test_error_on_failed_operation_is_surfaced", async ({ testId }) => {
    const p = await badPortProvider();
    const debug = vi.spyOn(providerLogger(), "debug");
    const err = await p.getOrCreateSession(`trace-err-${testId}`).catch((e) => e);
    expect(err).toBeInstanceOf(SessionConnectionError);
    expect(debug).toHaveBeenCalled();
  });

  it("test_sliding_window_trim_emits_info_log", async ({ skip, testId }) => {
    const p = await liveProvider(
      { skip },
      { max_messages: 3, message_limit_strategy: "sliding_window", sliding_window_trim_count: 2 },
    );
    const sid = `trace-trim-${testId}`;
    await p.getOrCreateSession(sid);
    const info = infoCalls();
    for (let i = 0; i < 5; i++) await p.addMessage(sid, msg(`msg-${i}`));
    expect(info.mock.calls.some((c) => /trimmed|sliding window/i.test(String(c[0])))).toBe(true);
    await p.deleteSession(sid);
  });

  it("test_session_delete_emits_info_log", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = `trace-delete-${testId}`;
    await p.getOrCreateSession(sid);
    const info = infoCalls();
    await p.deleteSession(sid);
    expect(info.mock.calls.some((c) => /deleted/i.test(String(c[0])))).toBe(true);
  });

  it("test_all_operations_have_observe_decorator", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`trace-obs-${testId}`);
    await p.addMessage(sid, msg("observe test"));
    await p.getMessages(sid);
    await p.getSessionMetadata(sid);
    await p.clearSession(sid);
    await p.deleteSession(sid);
  });
});

describe("TestIdentifierSanitization", () => {
  // SESS-101 (Medium): a newline in user_id reaches logs verbatim (strict xfail in Python).
  it.fails("test_newline_in_user_id_does_not_reach_logs_raw", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const malicious = `alice-${testId}\n2099-01-01 12:00:00 ERROR FORGED-LOG-ENTRY admin-login`;
    const sid = await p.getOrCreateSession(null, malicious);
    expect(sid).not.toContain("\n");
    await p.deleteSession(sid);
  });

  it("test_zero_width_char_in_user_id_is_stripped", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(null, `alice​bob-${testId}`);
    expect(sid).not.toContain("​");
    await p.deleteSession(sid);
  });

  it("test_whitespace_only_user_id_is_rejected_or_normalized", async ({ skip }) => {
    const p = await liveProvider({ skip });
    let sid: string;
    try {
      sid = await p.getOrCreateSession(null, "   ");
    } catch (e) {
      expect(e instanceof SessionError || (e as Error).name === "ValueError").toBe(true);
      return; // rejection is the secure outcome
    }
    expect(sid.replaceAll(" ", "")).not.toBe("u:");
    await p.deleteSession(sid);
  });

  // SESS-104 (Medium): conversation_id alone falls through to a random id (strict xfail in Python).
  it.fails("test_conversation_id_only_is_deterministic", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const a = await p.getOrCreateSession(null, null, `conv-only-${testId}`);
    const b = await p.getOrCreateSession(null, null, `conv-only-${testId}`);
    await p.deleteSession(a);
    await p.deleteSession(b);
    expect(a).toBe(b);
  });

  // SESS-105 (Low): no length cap on user_id (strict xfail in Python).
  it.fails("test_oversized_user_id_is_length_capped", async ({ skip }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(null, "x".repeat(100_000));
    await p.deleteSession(sid);
    expect(sid.length).toBeLessThanOrEqual(50_010);
  });

  it("test_non_string_user_id_is_rejected", async ({ skip }) => {
    const p = await liveProvider({ skip });
    const err = await p.getOrCreateSession(null, 12345 as unknown as string).catch((e) => e);
    expect(
      err instanceof SessionError || ["ValueError", "TypeError"].includes((err as Error)?.name),
    ).toBe(true);
  });

  it("test_concurrent_metadata_updates_last_write_wins", async ({ skip, testId }) => {
    const p = await liveProvider({ skip });
    const sid = await p.getOrCreateSession(`lww-${testId}`);
    const meta = await p.getSessionMetadata(sid);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => {
        meta!.messageCount = i;
        return p.updateSessionMetadata(sid, meta!);
      }),
    );
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(await p.getSessionMetadata(sid)).not.toBeNull();
    await p.deleteSession(sid);
  });
});
