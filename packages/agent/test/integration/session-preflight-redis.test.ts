// Ported from tests/integration/test_session_preflight_redis.py @ continuum 2.1.0 (fa2f7de)
// The runner session preflight over a real AgentRunner + SessionClient + Redis session provider
// (only the LLM is faked). Needs Redis on SESSION_REDIS_HOST:SESSION_REDIS_PORT (default
// localhost:6380, password sdk123456789, as in Python); each test skips when it does not answer.
import { ensureIoredisLoaded } from "@shyftlabs/continuum-connectors/redis";
import {
  SessionClient,
  SessionConfig,
  SessionNotCreatedError,
  SessionNotFoundError,
} from "@shyftlabs/continuum-session";
import { RedisSessionProvider } from "@shyftlabs/continuum-session-redis";
import { captureLogs, test as it } from "@shyftlabs/continuum-test-utils";
import { describe, expect, onTestFinished, vi } from "vitest";
import { AgentRunner, BaseAgent, RunnerConfig } from "../../src/index.js";

const env = (k: string, d: string): string => process.env[k] || d;
const LIVE = {
  host: env("SESSION_REDIS_HOST", "localhost"),
  port: Number(env("SESSION_REDIS_PORT", "6380")),
  password: env("SESSION_REDIS_PASSWORD", "sdk123456789"),
};

const makeConfig = (strict = false): SessionConfig =>
  new SessionConfig({
    enabled: true,
    redis_host: LIVE.host,
    redis_port: LIVE.port,
    redis_password: LIVE.password,
    ttl_seconds: 300,
    max_messages: 100,
    strict_sessions: strict,
  });

async function redisProvider(skip: (note?: string) => never): Promise<RedisSessionProvider> {
  await ensureIoredisLoaded();
  const p = new RedisSessionProvider(makeConfig(), { autoInitialize: false });
  onTestFinished(() =>
    (p._redis as { client?: { disconnect(): void } } | null)?.client?.disconnect(),
  );
  if (!p.initialize() || !(await p.aping())) {
    skip(`Redis not available on ${LIVE.host}:${LIVE.port}`);
  }
  return p;
}

function sessionClient(provider: RedisSessionProvider, strict = false): SessionClient {
  // An explicit provider is trusted as-is (never swapped for the in-memory fallback).
  const sc = new SessionClient({ sessionConfig: makeConfig(strict), provider });
  expect(sc.persistenceDegraded).toBe(false);
  return sc;
}

function makeRunner(sc: SessionClient): AgentRunner {
  return new AgentRunner({
    llmClient: {
      chat: vi.fn(async () => ({
        content: "Noted!",
        tool_calls: null,
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        model: "gpt-4o-mini",
      })),
    },
    memoryClient: {
      isEnabled: false,
      config: { memory_isolation: "user" },
      search: vi.fn(async () => ({ results: [] })),
    } as never,
    sessionClient: sc as never,
    toolExecutor: null,
    container: { toolExecutor: null } as never,
    config: new RunnerConfig({ persistState: false }),
  });
}

function makeAgent(): BaseAgent {
  const a = new BaseAgent({
    name: "tea-bot",
    instructions: "You remember things.",
    model: "gpt-4o-mini",
  });
  // Short-term session persistence + the preflight only: long-term memory stays out of it.
  a.memoryConfig.searchMemories = false;
  a.memoryConfig.storeMemories = false;
  return a;
}

/** WARNING+ messages from the guardrail loggers. */
function warnings() {
  const logs = [
    captureLogs({ logger: "continuum.agent.runner" }),
    captureLogs({ logger: "continuum.agent.services.session_service" }),
  ];
  const messages = () =>
    logs.flatMap((l) => l.records.filter((r) => r.levelno >= 30).map((r) => r.getMessage()));
  return { has: (s: string) => messages().some((m) => m.includes(s)) };
}

describe("TestSessionPreflightRedis", () => {
  it("test_missing_session_warns_and_does_not_persist", async ({ skip, testId }) => {
    const sc = sessionClient(await redisProvider(skip));
    const sid = `missing-${testId}`;
    const cap = warnings();
    const resp = await makeRunner(sc).run(makeAgent(), "Remember I like tea", {
      sessionId: sid,
      userId: "u1",
    });
    expect(resp.status).toBe("success"); // non-breaking
    expect(cap.has("get_or_create_session")).toBe(true); // loud, actionable warning
    // Nothing persisted: the session was never created.
    await expect(sc.getConversationHistory(sid)).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it("test_missing_session_raises_in_strict_mode", async ({ skip, testId }) => {
    const sc = sessionClient(await redisProvider(skip), true);
    await expect(
      makeRunner(sc).run(makeAgent(), "hi", { sessionId: `strict-${testId}`, userId: "u1" }),
    ).rejects.toBeInstanceOf(SessionNotCreatedError);
  });

  it("test_require_session_per_call_overrides_config", async ({ skip, testId }) => {
    // Config is non-strict, but the per-call flag forces a raise.
    const sc = sessionClient(await redisProvider(skip), false);
    await expect(
      makeRunner(sc).run(makeAgent(), "hi", {
        sessionId: `percall-${testId}`,
        userId: "u1",
        requireSession: true,
      }),
    ).rejects.toBeInstanceOf(SessionNotCreatedError);
  });

  it("test_create_then_run_persists_and_no_warning", async ({ skip, testId }) => {
    const sc = sessionClient(await redisProvider(skip));
    const sid = await sc.getOrCreateSession(`good-${testId}`, "u1");
    const cap = warnings();
    const resp = await makeRunner(sc).run(makeAgent(), "Remember I like tea", {
      sessionId: sid,
      userId: "u1",
    });
    expect(resp.status).toBe("success");
    expect(cap.has("get_or_create_session")).toBe(false);
    expect(cap.has("user_id mismatch")).toBe(false);
    const roles = (await sc.getConversationHistory(sid)).map((m) => m.role);
    expect(roles).toContain("user");
    expect(roles).toContain("assistant");
  });

  it("test_user_id_mismatch_warns", async ({ skip, testId }) => {
    const sc = sessionClient(await redisProvider(skip));
    const sid = await sc.getOrCreateSession(`mismatch-${testId}`, "u1");
    const cap = warnings();
    await makeRunner(sc).run(makeAgent(), "hi", { sessionId: sid, userId: "u2" });
    expect(cap.has("user_id mismatch")).toBe(true);
  });

  it("test_stateless_run_no_guardrail_warning", async ({ skip }) => {
    // No session_id: stateless. Even in strict mode no guardrail fires.
    const sc = sessionClient(await redisProvider(skip), true);
    const cap = warnings();
    const resp = await makeRunner(sc).run(makeAgent(), "just answer", { userId: "u1" });
    expect(resp.status).toBe("success");
    expect(cap.has("get_or_create_session")).toBe(false);
    expect(cap.has("user_id mismatch")).toBe(false);
  });
});
