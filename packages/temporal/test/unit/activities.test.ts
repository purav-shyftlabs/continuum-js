// TS-only (spec 07 WP6): run_agent_activity never throws and maps every failure to an error
// result, keeps heartbeating while the agent runs and clears its interval, and the notification
// activity delegates to the registry's handler. The activity context is faked.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ctx = vi.hoisted(() => ({
  heartbeat: vi.fn(),
  log: { error: vi.fn(), warn: vi.fn() },
}));
vi.mock("@temporalio/activity", () => ({ Context: { current: () => ctx } }));

import {
  type AgentRunResponse,
  getAgentRegistry,
  HEARTBEAT_INTERVAL,
  resetAgentRegistry,
  run_agent_activity,
  send_notification_activity,
} from "../../src/index.js";

const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/);
const params = fc.record({
  agent_name: name,
  input: fc.string(),
  session_id: fc.option(name, { nil: null }),
  user_id: fc.option(name, { nil: null }),
  metadata: fc.dictionary(name, fc.string(), { maxKeys: 3 }),
  tags: fc.array(name, { maxLength: 3 }),
});

function useRunner(run: (...a: unknown[]) => Promise<AgentRunResponse>): ReturnType<typeof vi.fn> {
  const spy = vi.fn(run);
  getAgentRegistry().setRunnerFactory(() => ({ run: spy }));
  return spy;
}

beforeEach(() => {
  resetAgentRegistry();
  ctx.heartbeat.mockClear();
  ctx.log.error.mockClear();
  ctx.log.warn.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  resetAgentRegistry();
});

describe("run_agent_activity", () => {
  it("passes the params to runner.run and maps the response", async () => {
    await fc.assert(
      fc.asyncProperty(params, fc.string(), fc.nat(), async (p, content, tokens) => {
        resetAgentRegistry();
        getAgentRegistry().register({ name: p.agent_name });
        const run = useRunner(async () => ({
          content,
          status: { value: "success" },
          structuredOutput: null,
          usage: { promptTokens: tokens, completionTokens: 1, totalTokens: tokens + 1 },
          agentsUsed: [p.agent_name],
          error: null,
        }));
        const result = await run_agent_activity(p);
        expect(run).toHaveBeenCalledWith({ name: p.agent_name }, p.input, {
          sessionId: p.session_id,
          userId: p.user_id,
          // Python `x if x else None`: empty metadata and tags are not passed.
          metadata: Object.keys(p.metadata).length ? p.metadata : undefined,
          tags: p.tags.length ? p.tags : undefined,
        });
        expect(result).toEqual({
          content,
          status: "success",
          structured_output: null,
          usage: { prompt_tokens: tokens, completion_tokens: 1, total_tokens: tokens + 1 },
          agents_used: [p.agent_name],
          error: null,
        });
        expect(ctx.heartbeat).toHaveBeenCalledWith(`Running agent: ${p.agent_name}`);
      }),
      { numRuns: 30 },
    );
  });

  it("never throws: any failure becomes an error result naming the agent", async () => {
    await fc.assert(
      fc.asyncProperty(params, fc.string(), fc.boolean(), async (p, message, registered) => {
        resetAgentRegistry();
        if (registered) getAgentRegistry().register({ name: p.agent_name });
        useRunner(async () => {
          throw new Error(message);
        });
        const result = await run_agent_activity(p);
        expect(result.status).toBe("error");
        expect(result.content).toBe("");
        expect(result.agents_used).toEqual([p.agent_name]);
        if (registered) expect(result.error).toBe(message);
        else expect(result.error).toContain(`Agent '${p.agent_name}' is not registered`);
      }),
      { numRuns: 30 },
    );
    // No runner factory at all is a failure too.
    resetAgentRegistry();
    const r = await run_agent_activity(fc.sample(params, 1)[0] as never);
    expect(r.status).toBe("error");
    expect(ctx.log.error).toHaveBeenCalled();
  });

  it("heartbeats every interval while the agent runs and clears the interval after", async () => {
    vi.useFakeTimers();
    const turns = fc.sample(fc.integer({ min: 1, max: 6 }), 1)[0] as number;
    getAgentRegistry().register({ name: "slow" });
    let finish: (r: AgentRunResponse) => void = () => {};
    useRunner(() => new Promise((resolve) => (finish = resolve)));
    const pending = run_agent_activity({
      agent_name: "slow",
      input: "x",
      session_id: null,
      user_id: null,
      metadata: {},
      tags: [],
    });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL * 1000 * turns);
    finish({ content: "done", status: "success" });
    await pending;
    expect(ctx.heartbeat.mock.calls.map((c) => c[0])).toEqual([
      "Running agent: slow",
      ...Array.from({ length: turns }, (_, i) => `Agent slow running (turn ~${i + 1})`),
    ]);
    expect(vi.getTimerCount(), "the heartbeat interval was not cleared").toBe(0);
  });
});

describe("send_notification_activity", () => {
  it("awaits the registered handler with the params", async () => {
    const seen: unknown[] = [];
    getAgentRegistry().setNotificationHandler(async (p) => {
      await Promise.resolve();
      seen.push(p);
    });
    const p = { type: "approval_required", payload: { request_id: "r" } };
    await send_notification_activity(p);
    expect(seen).toEqual([p]);
    expect(ctx.log.warn).not.toHaveBeenCalled();
  });

  it("warns when no handler is configured", async () => {
    await send_notification_activity({ type: "approval_required", payload: {} });
    expect(ctx.log.warn).toHaveBeenCalledWith(
      "No notification handler configured; approval notification dropped",
    );
  });
});
