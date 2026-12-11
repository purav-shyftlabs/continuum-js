// TS-only: generated-data invariants for @shyftlabs/continuum-trace (spec 02 §3.2-3.3); the byte-level parity
// with Python is the conformance suite (conformance/fixtures/trace).
import { getLogger, PyDateTime, pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import RedisMock from "ioredis-mock";
import { describe, expect, it, vi } from "vitest";
import {
  applyOverride,
  DecisionStep,
  DecisionTrace,
  diffTraces,
  type RedisLike,
  RedisTraceStore,
  redactionMarker,
  StepKind,
  TraceRecorder,
} from "../../src/index.js";

const json = fc.jsonValue({ maxDepth: 2 });
const name = fc.string({ maxLength: 8 });
const kind = fc.constantFrom(...Object.values(StepKind));
const date = fc
  .date({
    min: new Date("0001-01-01T00:00:00Z"),
    max: new Date("9999-12-31T00:00:00Z"),
    noInvalidDate: true,
  })
  .map(PyDateTime.fromDate);

const step = fc
  .record({
    stepId: name,
    kind,
    agentName: name,
    turn: fc.nat(20),
    parentId: fc.option(name),
    agentStack: fc.array(name, { maxLength: 3 }),
    input: json,
    decision: json,
    rationale: fc.option(fc.string()),
    output: json,
    totalTokens: fc.nat(10_000),
    latencyMs: fc.nat(10_000),
    status: fc.constantFrom("ok", "error"),
    startedAt: date,
    dataLabels: fc.array(name, { maxLength: 3 }),
  })
  .map((s) => new DecisionStep(s));

const trace = fc
  .record({
    runId: name,
    rootAgent: name,
    userQuery: fc.string(),
    finalResponse: fc.string(),
    steps: fc.array(step, { maxLength: 6 }),
    handoffChain: fc.array(name, { maxLength: 3 }),
    createdAt: date,
    completedAt: fc.option(date),
  })
  .map((t) => new DecisionTrace(t));

const message = fc.record({
  role: fc.constantFrom("system", "user", "assistant", "tool"),
  content: json,
  tool_call_id: fc.constantFrom("c1", "c2"),
});

describe("DecisionTrace", () => {
  it("round-trips through toDict / fromDict and JSON", () => {
    fc.assert(
      fc.property(trace, (t) => {
        const wire = pyJsonDumps(t.toDict());
        expect(pyJsonDumps(DecisionTrace.fromDict(JSON.parse(wire)).toDict())).toBe(wire);
        expect(pyJsonDumps(DecisionTrace.fromDict(t.toDict()).toDict())).toBe(wire);
      }),
    );
  });

  it("redactedCopy blanks every non-null content field, keeps the skeleton, mutates nothing", () => {
    fc.assert(
      fc.property(trace, fc.option(name), (t, policy) => {
        const before = pyJsonDumps(t.toDict());
        const red = t.redactedCopy(policy);
        const marker = redactionMarker(policy);
        expect(pyJsonDumps(t.toDict())).toBe(before);
        expect(red.userQuery).toBe(t.userQuery ? marker : "");
        red.steps.forEach((s, i) => {
          const o = t.steps[i] as DecisionStep;
          expect(s.input).toBe(o.input === null ? null : marker);
          expect(s.output).toBe(o.output === null ? null : marker);
          expect(s.rationale).toBe(o.rationale === null ? null : marker);
          expect(s.messagesSnapshot).toBeNull();
          expect([s.decision, s.stepId, s.totalTokens]).toEqual([
            o.decision,
            o.stepId,
            o.totalTokens,
          ]);
        });
        expect(red.metrics()).toEqual(t.metrics());
      }),
    );
  });

  it("diffTraces of a trace with itself changes nothing; added/removed track lengths", () => {
    fc.assert(
      fc.property(trace, trace, (a, b) => {
        expect(diffTraces(a, DecisionTrace.fromDict(a.toDict())).steps_changed).toBe(0);
        const d = diffTraces(a, b);
        expect(d.steps_changed).toBe(d.step_diffs.length);
        const count = (k: string) => d.step_diffs.filter((x) => x.kind === k).length;
        expect(count("added")).toBe(Math.max(0, b.steps.length - a.steps.length));
        expect(count("removed")).toBe(Math.max(0, a.steps.length - b.steps.length));
      }),
    );
  });
});

describe("applyOverride", () => {
  it("never mutates its input and applies each edit", () => {
    const override = fc.record(
      {
        system: fc.string(),
        set_tool_result: fc.record({ tool_call_id: fc.constantFrom("c1", "c2"), content: json }),
        replace_last_user: fc.string(),
        append: message,
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(fc.array(message, { maxLength: 6 }), override, (msgs, o) => {
        const before = structuredClone(msgs);
        const out = applyOverride(msgs, o);
        expect(msgs).toEqual(before);
        const inserted = "system" in o && msgs[0]?.role !== "system" ? 1 : 0;
        expect(out.length).toBe(msgs.length + inserted + ("append" in o ? 1 : 0));
        if ("system" in o) expect(out[0]).toEqual({ role: "system", content: o.system });
        if (o.set_tool_result) {
          // the appended message comes after the tool-result edit
          for (const m of "append" in o ? out.slice(0, -1) : out) {
            if (m.role === "tool" && m.tool_call_id === o.set_tool_result.tool_call_id) {
              expect(m.content).toEqual(o.set_tool_result.content);
            }
          }
        }
      }),
    );
  });
});

describe("TraceRecorder", () => {
  it("numbers steps s1..sN, absorbs with fresh unique ids and a stage marker", () => {
    fc.assert(
      fc.property(fc.nat(6), fc.nat(6), fc.nat(5), (n, m, stage) => {
        const rec = new TraceRecorder("r", "root");
        const branch = new TraceRecorder("r:b0", "root");
        const ids = Array.from({ length: n }, (_, i) => rec.recordLlmCall("a", i));
        for (let i = 0; i < m; i++) branch.recordLlmCall("b", i, { parentId: i ? `s${i}` : null });
        expect(ids).toEqual(Array.from({ length: n }, (_, i) => `s${i + 1}`));
        rec.absorb(branch.trace.steps, { stage, label: "b", orchestratorName: "orch" });
        const all = rec.trace.steps.map((s) => s.stepId);
        expect(all).toEqual(Array.from({ length: n + m + 1 }, (_, i) => `s${i + 1}`));
        expect(rec.trace.steps[n]?.decision).toEqual({ stage, label: "b" });
        for (const s of rec.trace.steps.slice(n + 1)) {
          expect(s.agentStack[0]).toBe("orch");
          if (s.parentId !== null) expect(all.indexOf(s.parentId)).toBeGreaterThan(n);
        }
      }),
    );
  });

  it("sorts data labels by code point and keeps duplicates; drops snapshots without checkpoint", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 5 }), fc.boolean(), (labels, checkpoint) => {
        const rec = new TraceRecorder("r", "a", "", { checkpoint });
        const snap = [{ role: "user", content: "x" }];
        rec.recordLlmCall("a", 1, { dataLabels: new Set(labels), messagesSnapshot: snap });
        rec.record(StepKind.REASONING, "a", { dataLabels: labels });
        const [s1, s2] = rec.trace.steps as [DecisionStep, DecisionStep];
        const cp = (x: string) => [...x].map((c) => c.codePointAt(0) as number);
        const sorted = [...labels].sort((x, y) => {
          const [a, b] = [cp(x), cp(y)];
          for (let i = 0; i < Math.min(a.length, b.length); i++) {
            if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
          }
          return a.length - b.length;
        });
        expect(s2.dataLabels).toEqual(sorted);
        expect(s1.dataLabels).toEqual(sorted.filter((x, i) => sorted.indexOf(x) === i));
        expect(s1.messagesSnapshot).toEqual(checkpoint ? snap : null);
      }),
    );
  });

  it("drops records once closed (an abandoned branch)", () => {
    const rec = new TraceRecorder("r", "a");
    rec.recordLlmCall("a", 1);
    rec.closed = true;
    rec.recordHandoff("a", "b", 1);
    rec.absorb([], { stage: 0, label: "x", orchestratorName: "o" });
    expect(rec.trace.steps.length).toBe(1);
    expect(rec.trace.handoffChain).toEqual([]);
  });
});

describe("RedisTraceStore (ioredis-mock)", () => {
  it("stores json.dumps(to_dict()) under {prefix}:{run_id} with the TTL and reads it back", async () => {
    await fc.assert(
      fc.asyncProperty(trace, fc.integer({ min: 1, max: 10 ** 6 }), async (t, ttl) => {
        const client = new RedisMock();
        const store = new RedisTraceStore({
          client: client as unknown as RedisLike,
          ttlSeconds: ttl,
        });
        const savedAt = Date.now();
        await store.save(t);
        const key = `orchestrator:trace:${t.runId}`;
        expect(await client.get(key)).toBe(pyJsonDumps(t.toDict()));
        // The TTL counts down in wall-clock seconds, as in Redis; a slow runner may cross a second.
        const left = await client.ttl(key);
        expect(left).toBeLessThanOrEqual(ttl);
        expect(left).toBeGreaterThanOrEqual(ttl - Math.ceil((Date.now() - savedAt) / 1000));
        expect(pyJsonDumps((await store.get(t.runId))?.toDict())).toBe(pyJsonDumps(t.toDict()));
        expect(await store.delete(t.runId)).toBe(true);
        expect(await store.get(t.runId)).toBeNull();
        expect(await store.delete(t.runId)).toBe(false);
        client.disconnect();
      }),
      { numRuns: 30 },
    );
  });

  it("logs and swallows client errors, but a stored value that does not parse throws", async () => {
    const warning = vi.spyOn(getLogger("continuum.agent.trace.store"), "warning");
    const boom = () => Promise.reject(new Error("down"));
    const store = new RedisTraceStore({ client: { setex: boom, get: boom, del: boom } });
    const t = new DecisionTrace({ runId: "r1", rootAgent: "a" });
    await store.save(t);
    expect(await store.get("r1")).toBeNull();
    expect(await store.delete("r1")).toBe(false);
    expect(warning.mock.calls).toEqual([
      ["Failed to persist decision trace %s: %s", "r1", "down"],
      ["Failed to read decision trace %s: %s", "r1", "down"],
      ["Failed to delete decision trace %s: %s", "r1", "down"],
    ]);
    const bad = new RedisTraceStore({
      client: { setex: boom, del: boom, get: async () => "{not json" },
    });
    await expect(bad.get("r1")).rejects.toThrow(SyntaxError);
  });
});
