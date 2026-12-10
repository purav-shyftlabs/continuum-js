// Ported from tests/integration/test_trace_store_redis.py @ continuum 2.1.0 (fa2f7de)
/**
 * Integration tests for RedisTraceStore against the real session Redis (SESSION_REDIS_*, port 6380).
 * They exercise the real connection path (no injected client): the store builds its own ioredis
 * client from settings, as in production. Skipped when Redis is not reachable.
 */
import type { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DecisionStep, DecisionTrace, RedisTraceStore, StepKind } from "../../src/index.js";

const PREFIX = "test:trace:integration";

function trace(runId: string): DecisionTrace {
  const t = new DecisionTrace({
    runId,
    rootAgent: "support_agent",
    userQuery: "Is my order delayed?",
  });
  const think = t.add(
    new DecisionStep({
      stepId: "s1",
      kind: StepKind.REASONING,
      agentName: "support_agent",
      turn: 1,
      rationale: "check the order first",
    }),
  );
  t.add(
    new DecisionStep({
      stepId: "s2",
      kind: StepKind.TOOL_CALL,
      agentName: "support_agent",
      turn: 1,
      parentId: think.stepId,
      input: { tool: "lookup_order", args: { order_id: 123 } },
      output: { status: "shipped" },
      latencyMs: 1200,
    }),
  );
  t.add(
    new DecisionStep({
      stepId: "s3",
      kind: StepKind.LLM_CALL,
      agentName: "support_agent",
      turn: 2,
      parentId: "s2",
      output: "No, ships tomorrow.",
      totalTokens: 240,
    }),
  );
  t.finalResponse = "No, ships tomorrow.";
  return t;
}

describe("TestRedisTraceStoreIntegration", () => {
  let store: RedisTraceStore;
  let redis: Redis;
  let testId: string;

  beforeEach(async (ctx) => {
    store = new RedisTraceStore({ prefix: PREFIX, ttlSeconds: 60 });
    redis = (await store.client()) as Redis;
    try {
      await redis.ping();
    } catch {
      redis.disconnect();
      ctx.skip("Session Redis not reachable on configured host/port");
    }
    testId = crypto.randomUUID().slice(0, 8);
  });

  afterEach(async () => {
    if (redis.status !== "ready") return;
    // Clean up only this test's keys (never a global flush).
    for await (const keys of redis.scanStream({ match: `${PREFIX}:*` })) {
      for (const key of keys as string[]) await redis.del(key);
    }
    await redis.quit();
  });

  it("test_save_then_get_roundtrips_through_real_redis", async () => {
    const runId = `run-${testId}`;
    await store.save(trace(runId));

    const got = await store.get(runId);
    expect(got).not.toBeNull();
    expect(got?.runId).toBe(runId);
    expect(got?.finalResponse).toBe("No, ships tomorrow.");
    expect(got?.steps.map((s) => s.kind)).toEqual([
      StepKind.REASONING,
      StepKind.TOOL_CALL,
      StepKind.LLM_CALL,
    ]);
    expect(got?.steps[1]?.input).toEqual({ tool: "lookup_order", args: { order_id: 123 } });
    expect(got?.metrics().total_tokens).toBe(240);
  });

  it("test_ttl_applied_on_real_key", async () => {
    const runId = `run-ttl-${testId}`;
    await store.save(trace(runId));
    const ttl = await redis.ttl(`${PREFIX}:${runId}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it("test_get_unknown_returns_none", async () => {
    expect(await store.get(`missing-${testId}`)).toBeNull();
  });

  it("test_delete_removes_key", async () => {
    const runId = `run-del-${testId}`;
    await store.save(trace(runId));
    expect(await store.delete(runId)).toBe(true);
    expect(await store.get(runId)).toBeNull();
    expect(await store.delete(runId)).toBe(false);
  });
});
