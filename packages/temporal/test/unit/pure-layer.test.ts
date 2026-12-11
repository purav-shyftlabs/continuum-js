// TS-only: spec 07 §2/§3.6 behaviour of the pure Temporal layer (errors, config, registry, payload
// models) that the Python suite covers only indirectly, plus the no-@temporalio rule for ./types.
import { readdirSync, readFileSync } from "node:fs";
import {
  ErrorCategory,
  ErrorSeverity,
  OrchestratorError,
  resetSettings,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as types from "../../src/types/index.js";
import {
  AgentActivityResult,
  AgentNotRegisteredError,
  AgentRegistry,
  AgentStep,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStep,
  ApprovalTimeoutError,
  getAgentRegistry,
  parseStep,
  resetAgentRegistry,
  TemporalActivityError,
  TemporalConfig,
  TemporalConnectionError,
  TemporalError,
  TemporalWorkflowError,
  WorkflowCancelledError,
  WorkflowResult,
} from "../../src/types/index.js";

const ERRORS = [
  [TemporalError, "TEMPORAL_ERROR", "Temporal integration error", "internal", "high"],
  [
    TemporalConnectionError,
    "TEMPORAL_CONNECTION_ERROR",
    "Failed to connect to Temporal server",
    "network",
    "high",
  ],
  [TemporalWorkflowError, "TEMPORAL_WORKFLOW_ERROR", "Temporal workflow error", "internal", "high"],
  [TemporalActivityError, "TEMPORAL_ACTIVITY_ERROR", "Temporal activity error", "internal", "high"],
  [
    AgentNotRegisteredError,
    "AGENT_NOT_REGISTERED",
    "Agent not registered in the Temporal agent registry",
    "configuration",
    "high",
  ],
  [ApprovalTimeoutError, "APPROVAL_TIMEOUT", "Approval request timed out", "internal", "medium"],
  [WorkflowCancelledError, "WORKFLOW_CANCELLED", "Workflow was cancelled", "internal", "medium"],
] as const;

describe("temporal errors", () => {
  it.each(ERRORS)(
    "%o has the §3.6 code, message, category and severity",
    (Cls, code, msg, cat, sev) => {
      const e = new Cls();
      expect(e).toBeInstanceOf(TemporalError);
      expect(e).toBeInstanceOf(OrchestratorError);
      expect(e.name).toBe(Cls.name);
      expect([e.errorCode, e.message, e.category, e.severity]).toEqual([code, msg, cat, sev]);
      expect(Object.values(ErrorCategory)).toContain(cat);
      expect(Object.values(ErrorSeverity)).toContain(sev);
    },
  );

  it("merges keyword fields into context only when truthy", () => {
    const maybe = fc.option(fc.string(), { nil: undefined });
    fc.assert(
      fc.property(maybe, maybe, fc.dictionary(fc.string(), fc.string()), (host, ns, ctx) => {
        const e = new TemporalConnectionError(null, { host, namespace: ns, context: { ...ctx } });
        const expected: Record<string, unknown> = { ...ctx };
        if (host) expected.host = host;
        if (ns) expected.namespace = ns;
        expect(e.context).toEqual(expected);
      }),
    );
    expect(new TemporalWorkflowError("m", { workflowId: "w", workflowType: "" }).context).toEqual({
      workflow_id: "w",
    });
    expect(new TemporalActivityError("m", { activityName: "a", agentName: "b" }).context).toEqual({
      activity_name: "a",
      agent_name: "b",
    });
    expect(new WorkflowCancelledError("m", { workflowId: "w" }).context).toEqual({
      workflow_id: "w",
    });
  });

  it("keeps empty available_agents and a zero timeout_seconds (not-null checks)", () => {
    fc.assert(
      fc.property(fc.array(fc.string()), fc.nat(), (agents, secs) => {
        expect(new AgentNotRegisteredError(null, { availableAgents: agents }).context).toEqual({
          available_agents: agents,
        });
        expect(new ApprovalTimeoutError(null, { timeoutSeconds: secs }).context).toEqual({
          timeout_seconds: secs,
        });
      }),
    );
    expect(new AgentNotRegisteredError().context).toEqual({});
    expect(new ApprovalTimeoutError().context).toEqual({});
  });
});

describe("TemporalConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSettings();
  });

  it("has the Python dataclass defaults and keeps overrides", () => {
    expect({ ...new TemporalConfig() }).toEqual({
      enabled: false,
      host: "localhost:7233",
      namespace: "default",
      tls: false,
      api_key: null,
      task_queue: "orchestrator-agents",
      enable_human_in_loop: true,
      approval_timeout_seconds: 86400,
      workflow_execution_timeout: 604800,
      activity_start_to_close_timeout: 300,
      activity_retry_max_attempts: 3,
    });
    fc.assert(
      fc.property(fc.string(), fc.boolean(), fc.option(fc.string()), (host, tls, apiKey) => {
        const c = new TemporalConfig({ host, tls, api_key: apiKey, namespace: undefined });
        expect([c.host, c.tls, c.api_key, c.namespace]).toEqual([host, tls, apiKey, "default"]);
      }),
    );
  });

  it("fromSettings reads the TEMPORAL_* env through settings", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9.-]{0,20}:\d{1,5}$/),
        fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/),
        fc.boolean(),
        fc.integer({ min: 1, max: 10_000_000 }),
        (host, queue, tls, timeout) => {
          vi.stubEnv("TEMPORAL_HOST", host);
          vi.stubEnv("TEMPORAL_TASK_QUEUE", queue);
          vi.stubEnv("TEMPORAL_TLS", String(tls));
          vi.stubEnv("TEMPORAL_WORKFLOW_EXECUTION_TIMEOUT", String(timeout));
          resetSettings();
          const c = TemporalConfig.fromSettings();
          expect([c.host, c.task_queue, c.tls, c.workflow_execution_timeout]).toEqual([
            host,
            queue,
            tls,
            timeout,
          ]);
          expect(c.namespace).toBe("default");
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("AgentRegistry", () => {
  const names = fc.uniqueArray(fc.string({ minLength: 1 }), { maxLength: 10 });

  it("get() of a missing agent names it and lists the registered ones in insertion order", () => {
    fc.assert(
      fc.property(names, fc.string(), (registered, missing) => {
        fc.pre(!registered.includes(missing));
        const r = new AgentRegistry();
        r.registerMany(registered.map((name) => ({ name })));
        let err: unknown;
        try {
          r.get(missing);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(AgentNotRegisteredError);
        const e = err as AgentNotRegisteredError;
        expect(e.message).toBe(`Agent '${missing}' is not registered`);
        expect(e.context).toEqual({
          ...(missing ? { agent_name: missing } : {}),
          available_agents: registered,
        });
      }),
    );
  });

  it("register replaces by name and get returns the latest agent", () => {
    fc.assert(
      fc.property(names, (list) => {
        const r = new AgentRegistry();
        for (const name of list) r.register({ name });
        const latest = list.map((name) => ({ name, v: 2 }));
        r.registerMany(latest);
        expect(r.listAgents()).toEqual(list);
        for (const a of latest) expect(r.get(a.name)).toBe(a);
      }),
    );
  });

  it("caches the runner, resets it on setRunnerFactory, and clear() resets everything", () => {
    const r = new AgentRegistry();
    const factory = vi.fn(() => ({ run: vi.fn() }));
    r.setRunnerFactory(factory);
    const first = r.getRunner();
    expect(r.getRunner()).toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
    r.setRunnerFactory(factory);
    expect(r.getRunner()).not.toBe(first);
    const handler = vi.fn();
    r.setNotificationHandler(handler);
    r.register({ name: "a" });
    expect(r.getNotificationHandler()).toBe(handler);
    r.clear();
    expect([r.listAgents(), r.getNotificationHandler()]).toEqual([[], null]);
    expect(() => r.getRunner()).toThrow(/01-WP6/);
  });

  it("getAgentRegistry is a singleton until resetAgentRegistry", () => {
    const a = getAgentRegistry();
    expect(getAgentRegistry()).toBe(a);
    resetAgentRegistry();
    expect(getAgentRegistry()).not.toBe(a);
  });
});

describe("payload models", () => {
  it("dump every field with null (never undefined), like pydantic_data_converter", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (status, name) => {
        expect(WorkflowResult.parse({ status })).toEqual({
          status,
          content: null,
          step_results: [],
          approval_decisions: [],
          error: null,
        });
        expect(AgentStep.parse({ agent_name: name, extra: 1 })).toEqual({
          type: "agent",
          agent_name: name,
          input: null,
          timeout: 300,
          retries: 3,
          metadata: {},
        });
        expect(AgentActivityResult.parse({ content: name, status })).toEqual({
          content: name,
          status,
          structured_output: null,
          usage: {},
          agents_used: [],
          error: null,
        });
      }),
    );
  });

  it("coerce numeric strings, bools and integral floats into int fields (pydantic lax mode)", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1e9, max: 1e9 }), fc.nat(3), (n, form) => {
        const text = [String(n), ` ${n} `, `${n}.00`, String(n).replace(/(\d)(\d)$/, "$1_$2")][
          form
        ] as string;
        expect(AgentStep.parse({ agent_name: "a", timeout: text }).timeout).toBe(n);
        expect(AgentStep.parse({ agent_name: "a", retries: n + 0.0 }).retries).toBe(n);
      }),
    );
    expect(AgentStep.parse({ agent_name: "a", timeout: true }).timeout).toBe(1);
    for (const bad of ["3.5", "1e3", "", "0x1", "1__0", "_1", "3.", 3.5, null]) {
      expect(AgentStep.safeParse({ agent_name: "a", timeout: bad }).success).toBe(false);
    }
  });

  it("parseStep returns the model for each type, and names the Python type for non-dicts", () => {
    expect(parseStep({ type: "approval", description: "d" })).toEqual(
      ApprovalStep.parse({ description: "d" }),
    );
    expect(parseStep({ type: "wait", duration_seconds: "5" })).toEqual({
      type: "wait",
      duration_seconds: 5,
    });
    expect(parseStep({ type: "parallel", agents: [{ agent_name: "x" }] })).toMatchObject({
      merge_strategy: "concatenate",
      agents: [{ type: "agent", agent_name: "x" }],
    });
    expect(parseStep({ type: "conditional", condition_agent: "c" })).toMatchObject({
      if_true: [],
      if_false: [],
    });
    expect(() => parseStep({ type: "toString" })).toThrow("Unknown step type: toString");
    for (const [v, t] of [
      [null, "NoneType"],
      [[1], "list"],
      ["s", "str"],
      [1, "int"],
      [1.5, "float"],
      [true, "bool"],
    ] as const) {
      expect(() => parseStep(v)).toThrow(new TypeError(`'${t}' object has no attribute 'get'`));
    }
  });

  it("default created_at/decided_at to Python datetime.now(UTC).isoformat()", () => {
    const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/;
    const d = ApprovalDecision.parse({ request_id: "r", decision: "approved", decided_by: "a" });
    expect(d.decided_at).toMatch(iso);
    expect(d.reason).toBeNull();
    const req = ApprovalRequest.parse({
      request_id: "r",
      workflow_id: "w",
      step_index: "2",
      description: "d",
    });
    expect(req.created_at).toMatch(iso);
    expect([req.step_index, req.timeout, req.context, req.approvers]).toEqual([2, 86400, null, []]);
  });

  it("fromAgentResponse reads an enum status's value and truncates token counts like int()", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("success", "error"),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        // zod records drop an own "__proto__" key (they rebuild the object).
        fc.option(
          fc.dictionary(
            fc.string().filter((k) => k !== "__proto__"),
            fc.jsonValue(),
          ),
          { nil: null },
        ),
        (status, tokens, structured) => {
          const r = AgentActivityResult.fromAgentResponse({
            content: null,
            status: { value: status },
            structured_output: structured,
            usage: { prompt_tokens: tokens, completion_tokens: 0, total_tokens: tokens },
            agents_used: null,
            error: "e",
          });
          expect(r).toEqual({
            content: "",
            status,
            structured_output: structured,
            usage: {
              prompt_tokens: Math.trunc(tokens),
              completion_tokens: 0,
              total_tokens: Math.trunc(tokens),
            },
            agents_used: [],
            error: "e",
          });
        },
      ),
    );
  });
});

describe("./types entry point", () => {
  it("exports the pure names and not the runtime approval adapter", () => {
    expect(types).toHaveProperty("ApprovalDecision");
    expect(types).toHaveProperty("TemporalConfig");
    expect(types).toHaveProperty("isAuthorized");
    expect(types).not.toHaveProperty("temporalToolApproval");
    expect(types).not.toHaveProperty("temporalApprovalHandler");
  });

  it("imports no @temporalio package", () => {
    const dir = new URL("../../src/types/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      expect(readFileSync(new URL(f, dir), "utf8"), f).not.toMatch(/["']@temporalio/);
    }
  });
});
