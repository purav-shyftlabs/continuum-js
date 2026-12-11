// TS-only: RateLimiter and Semaphore with fake timers, the timeout envelope (Python float `30.0s`),
// error envelopes, and generated-input invariants of execute_tool_calls and the refusal wording
// (spec 04 section 3, 04-WP4 acceptance).
import { getLogger, PolicyDecision, pyFloatRepr, pyJsonDumps } from "@shyftlabs/continuum-core";
import type { ToolCall } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCPToolArtifact,
  MCPUtil,
  RateLimiter,
  Semaphore,
  ToolAccessDeniedError,
  ToolApprovalDeniedError,
  ToolExecutor,
  ToolExecutorConfig,
} from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const call = (name: string, id = "c1", args = "{}"): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: args },
});

function executor(names: string[], config?: ToolExecutorConfig): ToolExecutor {
  const ex = new ToolExecutor({
    config: config ?? new ToolExecutorConfig({ rateLimitPerSecond: 0 }),
  });
  const server = fakeServer("srv");
  ex.toolRegistry = new Map(
    names.map((n) => [n, [server, { name: n, inputSchema: { type: "object", properties: {} } }]]),
  );
  return ex;
}

const artifact = (text: string, isError = false) =>
  new MCPToolArtifact({ toolName: "t", serverName: "srv", textContent: text, isError });

describe("RateLimiter", () => {
  it("admits a burst of `rate` calls, then makes callers wait at most 1/rate seconds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 10 }),
        async (rate, extra) => {
          vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
          try {
            const limiter = new RateLimiter(rate);
            const done: number[] = [];
            // Sequential callers, as the token bucket is consumed one acquire at a time.
            const run = (async () => {
              for (let k = 0; k < rate + extra; k++) {
                await limiter.acquire();
                done.push(performance.now());
              }
            })();
            await vi.runAllTimersAsync();
            await run;
            // The first `rate` acquisitions never wait.
            expect(done.slice(0, rate).every((t) => t === 0)).toBe(true);
            // The first call past the burst waits a full token; no wait is ever longer. (As in Python,
            // the slept time counts as refill, so a waiter's successor may pass straight through.)
            // Fake timers fire on whole milliseconds, hence the 1 ms slack.
            expect(Math.abs((done[rate] as number) - 1000 / rate)).toBeLessThanOrEqual(1);
            for (let k = rate; k < done.length; k++) {
              const gap = (done[k] as number) - (done[k - 1] as number);
              expect(gap).toBeGreaterThanOrEqual(0);
              expect(gap).toBeLessThanOrEqual(1000 / rate + 1);
            }
          } finally {
            vi.useRealTimers();
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  it("a rate <= 0 never waits", async () => {
    const limiter = new RateLimiter(0);
    for (let k = 0; k < 100; k++) await limiter.acquire();
    expect(limiter.lastUpdate).toBeNull();
  });
});

describe("Semaphore", () => {
  it("never runs more than `permits` tasks at once and runs them all", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.array(fc.nat(5), { maxLength: 20 }),
        async (permits, delays) => {
          const sem = new Semaphore(permits);
          let active = 0;
          let peak = 0;
          const results = await Promise.all(
            delays.map((d, i) =>
              sem.run(async () => {
                active++;
                peak = Math.max(peak, active);
                await new Promise((r) => setTimeout(r, d));
                active--;
                return i;
              }),
            ),
          );
          expect(results).toEqual(delays.map((_, i) => i));
          expect(peak).toBeLessThanOrEqual(permits);
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("envelopes", () => {
  it("a timeout returns the TimeoutError envelope with a Python float and records an artifact", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(0.01, 0.02, 0.05), async (timeout) => {
        vi.spyOn(MCPUtil, "invokeMcpToolWithArtifact").mockReturnValue(new Promise(() => {}));
        const ex = executor(
          ["slow"],
          new ToolExecutorConfig({ timeoutSeconds: timeout, rateLimitPerSecond: 0 }),
        );
        const msg = await ex.executeToolCall(call("slow"));
        expect(msg).toEqual({
          role: "tool",
          content: pyJsonDumps({
            error: `Tool 'slow' timed out after ${pyFloatRepr(timeout)}s`,
            error_type: "TimeoutError",
          }),
          tool_call_id: "c1",
        });
        const recorded = ex.runArtifacts.toolArtifacts[0];
        expect(recorded?.isError).toBe(true);
        expect(recorded?.latencyMs).toBe(timeout * 1000);
        vi.restoreAllMocks();
      }),
      { numRuns: 3 },
    );
  });

  it("the default timeout renders as 30.0", () => {
    expect(`${pyFloatRepr(new ToolExecutorConfig().timeoutSeconds)}s`).toBe("30.0s");
  });

  it("isError results and exceptions are wrapped; success passes the text through", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string(),
        fc.constantFrom("ok", "isError", "throws"),
        async (text, mode) => {
          const spy = vi.spyOn(MCPUtil, "invokeMcpToolWithArtifact");
          if (mode === "throws") spy.mockRejectedValue(new Error(text));
          else spy.mockResolvedValue([text, artifact(text, mode === "isError")]);
          const msg = await executor(["t"]).executeToolCall(call("t"));
          const expected =
            mode === "ok"
              ? text
              : mode === "isError"
                ? pyJsonDumps({ error: text, error_type: "MCPToolError", is_error: true })
                : pyJsonDumps({ error: text, error_type: "Error" });
          expect(msg.content).toBe(expected);
          spy.mockRestore();
        },
      ),
      { numRuns: 30 },
    );
  });
});

const name = fc.stringMatching(/^[a-z_]{1,12}$/);
const optText = fc.option(fc.string({ minLength: 1, maxLength: 20 }), { nil: null });

describe("executeToolCalls", () => {
  it("returns one message per call, in order, whatever each call does", async () => {
    // Failures are logged at ERROR by design; keep the run quiet.
    const quiet = () =>
      vi.spyOn(getLogger("continuum.tools.executor"), "error").mockImplementation(() => {});
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ name, outcome: fc.constantFrom("ok", "missing", "denied") }), {
          maxLength: 8,
        }),
        async (calls) => {
          quiet();
          const known = calls.filter((c) => c.outcome !== "missing").map((c) => c.name);
          const ex = executor(known);
          vi.spyOn(MCPUtil, "invokeMcpToolWithArtifact").mockImplementation(async (_s, tool) => [
            `ran ${tool.name}`,
            artifact(`ran ${tool.name}`),
          ]);
          const denied = new Set(calls.filter((c) => c.outcome === "denied").map((c) => c.name));
          const policyStore = {
            check: (_s: unknown, resource: string) =>
              new PolicyDecision({ allowed: !denied.has(resource.slice(5)), policyName: "p" }),
          };
          const tcs = calls.map((c, i) => call(c.name, `id-${i}`));
          const out = await ex.executeToolCalls(tcs, { policyStore, subject: "agent" });
          expect(out.map((m) => m.tool_call_id)).toEqual(tcs.map((t) => t.id));
          out.forEach((m, i) => {
            const n = tcs[i]?.function.name as string;
            if (!ex.toolRegistry.has(n)) expect(m.content).toMatch(/^Error executing tool '/);
            else if (denied.has(n)) expect(m.content).toMatch(/^POLICY DENIED: /);
            else expect(m.content).toBe(`ran ${n}`);
          });
          vi.restoreAllMocks();
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("refusal wording", () => {
  const ex = new ToolExecutor();
  it("approval refusals: DENIED or PENDING, with reviewer and reason when given", () => {
    fc.assert(
      fc.property(name, optText, optText, fc.boolean(), (tool, reviewer, reason, deferred) => {
        const err = new ToolApprovalDeniedError({ toolName: tool, reviewer, reason, deferred });
        const content = ex.processToolResults([err], [call(tool)])[0]?.content ?? "";
        const tail = reason ? `. ${reason}` : ".";
        if (deferred) {
          expect(content).toBe(
            `APPROVAL PENDING: '${tool}' has been sent for approval${tail} It has NOT been performed. Tell the user it is awaiting approval and that they should ask again once it has been reviewed.`,
          );
        } else {
          expect(content).toBe(
            `APPROVAL DENIED: '${tool}' was not approved${reviewer ? ` by ${reviewer}` : ""}${tail} Inform the user this action needs approval and was not performed.`,
          );
        }
      }),
    );
  });

  it("policy refusals: the denial message, else the policy name or 'unknown'", () => {
    fc.assert(
      fc.property(
        name,
        optText,
        fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
        (tool, policy, denial) => {
          const err = new ToolAccessDeniedError({
            toolName: tool,
            policyName: policy,
            denialMessage: denial,
          });
          const content = ex.processToolResults([err], [call(tool)])[0]?.content;
          expect(content).toBe(
            denial
              ? `POLICY DENIED: ${denial}`
              : `POLICY DENIED: '${tool}' was blocked by policy '${policy ?? "unknown"}'. Inform the user this operation is not permitted.`,
          );
        },
      ),
    );
  });
});
