// agent conformance (01-WP1): fixtures/agent against @shyftlabs/continuum-agent types and exceptions.
import { PyDateTime, pyJsonDumps, pyRepr } from "@shyftlabs/continuum-core";
import * as agent from "../../../packages/agent/src/index.js"; // from src: the package exports point at dist
import { agentBaseAdapters } from "./agent-base.js";
import { defineArea } from "./cases.js";

const {
  AgentEvent,
  AgentResponse,
  CircuitBreakerOpen,
  Handoff,
  HandoffData,
  RunContext,
  RunState,
  TokenUsage,
  ToolExecutionSummary,
} = agent;

/** Python errors keep their class name in `name`; the runner compares it as `pyName`. */
function py<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(e as Error, { pyName: (e as Error).name });
  }
}

type Dict = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;
const toCamel = (k: string): string => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const camel = (o: Dict): Dict =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [toCamel(k), v]));
const iso = (s: string | null): PyDateTime | null => (s ? PyDateTime.fromisoformat(s) : null);

// Classes whose first Python parameter is a free `message`: TS takes it positionally.
const MESSAGE_FIRST = new Set([
  "AgentError",
  "AgentConfigurationError",
  "AgentExecutionError",
  "AgentTimeoutError",
  "HandoffError",
  "AgentToolError",
  "WorkflowError",
  "SequentialWorkflowError",
  "ParallelWorkflowError",
  "LoopWorkflowError",
  "PlannerWorkflowError",
  "RunStateError",
  "RunStatePersistenceError",
  "RouterError",
]);

function buildException(i: Any): Error {
  const kw: Dict = { ...i.kwargs };
  const orig = kw.original_error as { type: string; message: string } | undefined;
  if (orig) {
    // Python str(KeyError(m)) is repr(m); the repo's KeyError carries that as its message.
    const msg = orig.type === "KeyError" ? pyRepr(orig.message) : orig.message;
    kw.original_error = Object.assign(new Error(msg), { name: orig.type });
  }
  if (kw.context) kw.context = { ...(kw.context as Dict) };
  const Cls = (agent as unknown as Record<string, new (...a: unknown[]) => Error>)[i.cls] as new (
    ...a: unknown[]
  ) => Error;
  if (!MESSAGE_FIRST.has(i.cls)) return new Cls(camel(kw));
  const { message, ...rest } = kw;
  return new Cls(message, camel(rest));
}

defineArea("agent", {
  "run-state": (i) => py(() => pyJsonDumps(RunState.fromDict(i).toDict())),
  "handoff-data": (i) => py(() => pyJsonDumps(HandoffData.fromDict(i).toDict())),
  "token-usage-add": (i) => TokenUsage.fromDict(i.a).add(TokenUsage.fromDict(i.b)).toDict(),
  "tool-summary": (i) => {
    const s = new ToolExecutionSummary();
    for (const op of i.ops as Any[]) {
      if (op.op === "add") {
        s.addToolExecution(op.tool_name, op.latency_ms, op.server_name, op.success, op.error);
      } else {
        s.setAuthInfo({
          jwtExpiry: op.jwt_expiry,
          apiKeyId: op.api_key_id,
          tokenType: op.token_type,
          ...op.extra,
        });
      }
    }
    return s.toDict();
  },
  "agent-response": (i) => {
    const r = new AgentResponse({
      ...(camel(i) as Any),
      usage: TokenUsage.fromDict(i.usage),
      handoff: i.handoff ? HandoffData.fromDict(i.handoff) : null,
      createdAt: iso(i.created_at),
      completedAt: iso(i.completed_at),
    });
    return pyJsonDumps(r.toDict());
  },
  "agent-event": (i) =>
    pyJsonDumps(new AgentEvent({ ...(camel(i) as Any), timestamp: iso(i.timestamp) }).toDict()),
  "run-context": (i) => {
    const ctx = new RunContext({
      ...(camel(i) as Any),
      handoffChain: (i.handoff_chain as Dict[]).map((h) => HandoffData.fromDict(h)),
      usage: TokenUsage.fromDict(i.usage),
      dataLabels: new Set(i.data_labels),
    });
    return pyJsonDumps(ctx.toDict());
  },
  exceptions: (i) => {
    const e = buildException(i) as agent.AgentError;
    const resp = AgentResponse.errorResponse(e, { agentName: "a", runId: "r" });
    return {
      name: e.name,
      message: e.message,
      str: e.toString(),
      context: e.context,
      policy_denied: agent.isPolicyDenied(e),
      error_response: { content: resp.content, error: resp.error, error_type: resp.errorType },
    };
  },
  ids: (i) => (i.kind === "run" ? agent.generateRunId() : agent.generateHandoffId()),
  "circuit-breaker-open": (i) => new CircuitBreakerOpen(i.remaining_cooldown).message,
  "handoff-tool": (i) =>
    new Handoff({ targetAgent: i.target_agent, description: i.description }).toToolDefinition(),
  ...agentBaseAdapters,
});
