// TS-only: spec 01 sections 3.1, 3.14 and 3.17 invariants of the agent wire types over generated
// data. Byte equality with Python runs in conformance/fixtures/agent.
import { PyDateTime, pyLen, pySlice } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentError,
  AgentResponse,
  generateHandoffId,
  generateRunId,
  HANDOFF_TOOL_PREFIX,
  Handoff,
  HandoffData,
  Route,
  RunContext,
  RunState,
  RunStatus,
  TerminationConfig,
  TokenUsage,
  ToolExecutionSummary,
} from "../../src/index.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 50 });
};
const n = fc.nat({ max: 1_000_000 });
const usage = fc.record({
  promptTokens: n,
  completionTokens: n,
  totalTokens: n,
  modelUsage: fc.dictionary(
    fc.string({ minLength: 1, maxLength: 6 }).filter((k) => !/^\d+$/.test(k) && k !== "__proto__"),
    fc.record({ prompt_tokens: n, completion_tokens: n, total_tokens: n }),
  ),
});

describe("ids", () => {
  it("run and handoff ids have Python's shape and do not repeat", () => {
    const runs = new Set(Array.from({ length: 200 }, generateRunId));
    const handoffs = new Set(Array.from({ length: 200 }, generateHandoffId));
    expect(runs.size).toBe(200);
    expect(handoffs.size).toBe(200);
    for (const id of runs) expect(id).toMatch(/^run_[0-9a-f]{16}$/);
    for (const id of handoffs) expect(id).toMatch(/^handoff_[0-9a-f]{12}$/);
  });
});

describe("TokenUsage", () => {
  it("add sums every count, merges model keys and mutates neither side", () => {
    run(
      fc.property(usage, usage, (x, y) => {
        const a = new TokenUsage(x);
        const b = new TokenUsage(y);
        const before = JSON.stringify([a.toDict(), b.toDict()]);
        const r = a.add(b);
        expect(r.totalTokens).toBe(x.totalTokens + y.totalTokens);
        expect(new Set(Object.keys(r.modelUsage))).toEqual(
          new Set([...Object.keys(x.modelUsage), ...Object.keys(y.modelUsage)]),
        );
        for (const [m, u] of Object.entries(r.modelUsage)) {
          expect(u.total_tokens).toBe(
            (x.modelUsage[m]?.total_tokens ?? 0) + (y.modelUsage[m]?.total_tokens ?? 0),
          );
        }
        expect(JSON.stringify([a.toDict(), b.toDict()])).toBe(before);
      }),
    );
  });
});

describe("RunState", () => {
  it("fromDict(toDict()) round-trips and leaves ownsTrace out", () => {
    run(
      fc.property(
        fc.string(),
        fc.array(fc.string()),
        fc.constantFrom(...Object.values(RunStatus)),
        n,
        usage,
        (id, stack, status, turns, u) => {
          const s = new RunState({
            runId: id,
            agentStack: stack,
            status,
            turnCount: turns,
            usage: new TokenUsage(u),
            ownsTrace: false,
          });
          const d = s.toDict();
          expect(d).not.toHaveProperty("owns_trace");
          expect(RunState.fromDict(d).toDict()).toEqual(d);
        },
      ),
    );
  });

  it("keeps Python's errors for a missing run_id and an unknown status", () => {
    expect(() => RunState.fromDict({})).toThrow(expect.objectContaining({ name: "KeyError" }));
    expect(() => RunState.fromDict({ run_id: "r", status: "nope" })).toThrow(
      "'nope' is not a valid RunStatus",
    );
  });

  it("defaults missing fields like Python", () => {
    const s = RunState.fromDict({ run_id: "r" });
    expect([s.status, s.maxTurns, s.turnCount, s.currentAgent]).toEqual(["pending", 25, 0, ""]);
  });
});

describe("HandoffData", () => {
  it("a missing timestamp falls back to now", () => {
    const before = Date.now();
    const h = HandoffData.fromDict({
      handoff_id: "h",
      from_agent: "a",
      to_agent: "b",
      reason: "r",
    });
    expect(h.timestamp.toDate().getTime()).toBeGreaterThanOrEqual(before - 1);
  });

  it("re-emits a Python timestamp byte for byte", () => {
    const ts = "2026-12-10T08:30:00.000123+05:30";
    const d = { handoff_id: "h", from_agent: "a", to_agent: "b", reason: "r", timestamp: ts };
    expect(HandoffData.fromDict(d).toDict().timestamp).toBe(ts);
  });
});

describe("ToolExecutionSummary", () => {
  const exec = fc.record({
    tool: fc.string({ maxLength: 8 }),
    latency: fc.double({ min: 0, max: 1e6, noNaN: true }),
    server: fc.option(fc.constantFrom("s1", "s2", "s3")),
    success: fc.boolean(),
    error: fc.option(fc.string({ unit: "grapheme", maxLength: 150 })),
  });

  it("counts executions, keeps servers unique and errors brief", () => {
    run(
      fc.property(fc.array(exec, { maxLength: 10 }), (execs) => {
        const s = new ToolExecutionSummary();
        for (const e of execs) s.addToolExecution(e.tool, e.latency, e.server, e.success, e.error);
        expect(s.toolCount).toBe(execs.length);
        expect(s.successCount + s.errorCount).toBe(execs.length);
        expect(new Set(s.serversUsed).size).toBe(s.serversUsed.length);
        const errs = execs.filter((e) => !e.success && e.error);
        expect(s.errors).toEqual(
          errs.map((e) => `${e.tool}: ${pySlice(e.error as string, 0, 100)}`),
        );
        expect(s.isEmpty()).toBe(execs.length === 0);
        expect(ToolExecutionSummary.fromDict(s.toDict()).toolsUsed).toEqual(s.toolsUsed);
      }),
    );
  });

  it("masks an api key id to its last four characters", () => {
    run(
      fc.property(fc.string({ unit: "grapheme", minLength: 1 }), (key) => {
        const s = new ToolExecutionSummary();
        s.setAuthInfo({ apiKeyId: key, region: "eu" });
        const masked = pyLen(key) > 4 ? `...${pySlice(key, -4)}` : "****";
        expect(s.authInfo).toEqual({ api_key_id: masked, region: "eu" });
      }),
    );
  });
});

describe("RunContext", () => {
  it("branchCopy isolates collections and usage, shares the rest", () => {
    run(
      fc.property(fc.array(fc.string()), fc.array(fc.string()), (labels, stack) => {
        const recorder = {};
        const ctx = new RunContext({
          runId: "r",
          dataLabels: new Set(labels),
          agentStack: stack,
          recorder,
        });
        ctx.retrievedMemories.push({ id: 1 });
        const b = ctx.branchCopy();
        expect(b).toBeInstanceOf(RunContext);
        expect(b.recorder).toBe(recorder);
        expect(b.retrievedMemories).toEqual([]);
        b.taint("new-label");
        b.agentStack.push("x");
        b.metadata.k = 1;
        expect(ctx.dataLabels.has("new-label")).toBe(labels.includes("new-label"));
        expect(ctx.agentStack).toEqual(stack);
        expect(ctx.metadata).toEqual({});
      }),
    );
  });

  it("taint is idempotent", () => {
    run(
      fc.property(fc.array(fc.string()), (labels) => {
        const ctx = new RunContext({ runId: "r" });
        ctx.taint(...labels);
        ctx.taint(...labels);
        expect(ctx.dataLabels).toEqual(new Set(labels));
      }),
    );
  });
});

describe("AgentResponse.errorResponse", () => {
  it("uses Python str(e) and the class name", () => {
    const e = new AgentError("boom", { agentName: "a" });
    const r = AgentResponse.errorResponse(e);
    expect(r.error).toBe("[ORCHESTRATOR_ERROR] boom | Context: agent_name=a");
    expect(r.content).toBe(`An error occurred: ${r.error}`);
    expect(r.errorType).toBe("AgentError");
    expect(AgentResponse.errorResponse("x").errorType).toBe("Error");
    expect(r.toDict()).not.toHaveProperty("decision_trace");
  });

  it("serialises timestamps with Python isoformat", () => {
    const createdAt = PyDateTime.fromisoformat("2026-01-02T03:04:05+00:00");
    expect(new AgentResponse({ content: "", createdAt }).toDict().created_at).toBe(
      "2026-01-02T03:04:05+00:00",
    );
  });
});

describe("Handoff, Route, TerminationConfig", () => {
  it("handoff tools are named with the shared prefix", () => {
    run(
      fc.property(fc.string(), fc.string(), (target, desc) => {
        const def = new Handoff({ targetAgent: target, description: desc }).toToolDefinition();
        expect((def.function as { name: string }).name).toBe(`${HANDOFF_TOOL_PREFIX}${target}`);
      }),
    );
  });

  it("a callable route condition renders as a function, a string as itself", () => {
    function isUrgent(): boolean {
      return true;
    }
    expect(
      new Route({ agentName: "a", description: "d", condition: isUrgent }).toDict().condition,
    ).toBe("<function isUrgent>");
    expect(new Route({ agentName: "a", description: "d", condition: "x" }).toDict().condition).toBe(
      "x",
    );
  });

  it("system_one_threshold must be in (0, 1]", () => {
    run(
      fc.property(fc.double(), (t) => {
        const make = () => new TerminationConfig({ systemOneThreshold: t });
        if (t > 0 && t <= 1) expect(make().systemOneThreshold).toBe(t);
        else expect(make).toThrow(/^system_one_threshold must be in \(0, 1\], got /);
      }),
    );
  });
});
