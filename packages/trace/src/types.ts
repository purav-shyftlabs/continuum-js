// Decision-trace data model (continuum.agent.trace.types). A run is an ordered list of DecisionStep
// records forming a tree via `parent_id`; everything round-trips through JSON (schema v2, §3.3).
import { compareCodePoints, isPlainObject, PyDateTime, pyReprStr } from "@shyftlabs/continuum-core";

export const SCHEMA_VERSION = 2;

/** The kind of decision a step represents (wire values). */
export const StepKind = {
  LLM_CALL: "llm_call",
  REASONING: "reasoning",
  TOOL_CALL: "tool_call",
  HANDOFF: "handoff",
  MEMORY_RETRIEVAL: "memory_retrieval",
  MEMORY_WRITE: "memory_write",
  ROUTING: "routing",
  GUARDRAIL: "guardrail",
  WORKFLOW_STEP: "workflow_step",
} as const;
export type StepKind = (typeof StepKind)[keyof typeof StepKind];

/** How much of the trace is attached to the response; the full trace is always persisted. */
export const TraceDetail = { OFF: "off", FULL: "full" } as const;
export type TraceDetail = (typeof TraceDetail)[keyof typeof TraceDetail];

const valueError = (message: string): Error =>
  Object.assign(new Error(message), { name: "ValueError" });

function enumValue<T extends string>(values: Record<string, T>, name: string, v: unknown): T {
  if (Object.values(values).includes(v as T)) return v as T;
  throw valueError(`${typeof v === "string" ? pyReprStr(v) : String(v)} is not a valid ${name}`);
}

/** `StepKind(value)`: throws `ValueError` for an unknown kind. */
export const parseStepKind = (v: unknown): StepKind => enumValue(StepKind, "StepKind", v);

/** `TraceDetail(value)`: throws `ValueError` for an unknown detail. */
export const parseTraceDetail = (v: unknown): TraceDetail =>
  enumValue(TraceDetail, "TraceDetail", v);

/** The placeholder written in place of redacted trace content. */
export function redactionMarker(policyName?: string | null): string {
  return `[redacted by data-label policy${policyName ? ` '${policyName}'` : ""}]`;
}

/** `copy.deepcopy` for trace payloads: lists, dicts and Maps are copied recursively. */
export function deepCopy<T>(v: T): T {
  if (Array.isArray(v)) return v.map(deepCopy) as T;
  if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, deepCopy(x)])) as T;
  if (isPlainObject(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepCopy(x)])) as T;
  }
  // shortcut: class instances (PyDateTime, user models) stay shared; Python would copy them too.
  return v;
}

// `undefined` takes the default; an explicit `null` is kept, as Python keeps an explicit None.
const or = <T>(v: T | undefined, d: T): T => (v === undefined ? d : v);

// CPython's "Did you mean" (Python/suggestions.c): Levenshtein over UTF-8 bytes, a case-only change
// costs 1 and any other edit 2; a candidate may need at most a third of the characters changed.
const MOVE = 2;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function distance(x: Uint8Array, y: Uint8Array, max: number): number {
  let [a, b] = [x, y];
  while (a.length && b.length && a[0] === b[0]) [a, b] = [a.subarray(1), b.subarray(1)];
  while (a.length && b.length && a.at(-1) === b.at(-1))
    [a, b] = [a.subarray(0, -1), b.subarray(0, -1)];
  if (!a.length || !b.length) return (a.length + b.length) * MOVE;
  if (a.length > 40 || b.length > 40) return max + 1;
  if (b.length < a.length) [a, b] = [b, a];
  if ((b.length - a.length) * MOVE > max) return max + 1;
  const lower = (c: number): number => (c >= 65 && c <= 90 ? c + 32 : c);
  const cost = (c: number, d: number): number =>
    (c & 31) !== (d & 31) ? MOVE : c === d ? 0 : lower(c) === lower(d) ? 1 : MOVE;
  const buf = Array.from(a, (_, i) => (i + 1) * MOVE);
  let result = 0;
  for (let j = 0; j < b.length; j++) {
    let dist = j * MOVE;
    result = dist;
    let min = Number.POSITIVE_INFINITY;
    for (let i = 0; i < a.length; i++) {
      const sub = dist + cost(b[j] as number, a[i] as number);
      dist = buf[i] as number;
      result = Math.min(Math.min(result, dist) + MOVE, sub);
      buf[i] = result;
      min = Math.min(min, result);
    }
    if (min > max) return max + 1;
  }
  return result;
}

function suggest(name: string, candidates: readonly string[]): string | undefined {
  const n = utf8(name);
  let best: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    if (c === name) continue;
    const item = utf8(c);
    const max = Math.min(Math.floor(((n.length + item.length + 3) * MOVE) / 6), bestDist - 1);
    const d = distance(n, item, max);
    if (d <= max && d < bestDist) [best, bestDist] = [c, d];
  }
  return best;
}

/** Python keyword construction: snake_case keys, unknown keys and missing required ones throw TypeError. */
function fromKwargs(
  cls: string,
  fields: readonly (readonly [string, string])[],
  required: number,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const camel = new Map(fields);
  for (const k of Object.keys(data)) {
    if (!camel.has(k)) {
      const hint = suggest(k, ["self", ...camel.keys()]);
      throw new TypeError(
        `${cls}.__init__() got an unexpected keyword argument '${k}'${hint ? `. Did you mean '${hint}'?` : ""}`,
      );
    }
  }
  const missing = fields.slice(0, required).filter(([k]) => !Object.hasOwn(data, k));
  if (missing.length) {
    const names = missing.map(([k]) => `'${k}'`);
    const list =
      names.length === 1
        ? names[0]
        : names.length === 2
          ? names.join(" and ")
          : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
    const noun = names.length === 1 ? "argument" : "arguments";
    throw new TypeError(
      `${cls}.__init__() missing ${names.length} required positional ${noun}: ${list}`,
    );
  }
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [camel.get(k), v]));
}

const STEP_FIELDS = [
  ["step_id", "stepId"],
  ["kind", "kind"],
  ["agent_name", "agentName"],
  ["turn", "turn"],
  ["parent_id", "parentId"],
  ["agent_stack", "agentStack"],
  ["input", "input"],
  ["decision", "decision"],
  ["rationale", "rationale"],
  ["output", "output"],
  ["prompt_tokens", "promptTokens"],
  ["completion_tokens", "completionTokens"],
  ["total_tokens", "totalTokens"],
  ["latency_ms", "latencyMs"],
  ["status", "status"],
  ["error", "error"],
  ["span_id", "spanId"],
  ["started_at", "startedAt"],
  ["messages_snapshot", "messagesSnapshot"],
  ["data_labels", "dataLabels"],
] as const;

/** Constructor fields of {@link DecisionStep}; omitted ones take the Python defaults. */
export interface DecisionStepInit {
  stepId: string;
  kind: StepKind;
  agentName: string;
  turn?: number;
  parentId?: string | null;
  agentStack?: string[];
  input?: unknown;
  decision?: unknown;
  rationale?: string | null;
  output?: unknown;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  latencyMs?: number;
  status?: string;
  error?: string | null;
  spanId?: string | null;
  startedAt?: PyDateTime;
  messagesSnapshot?: Record<string, unknown>[] | null;
  dataLabels?: string[];
}

/**
 * One decision made during a run. `input`/`output` hold the data entering and leaving the step,
 * `decision` the choice made and `rationale` the why; `input` is the resume point for fork.
 */
export class DecisionStep {
  stepId: string;
  kind: StepKind;
  agentName: string;
  turn: number;
  parentId: string | null;
  /** The handoff stack active when this step ran (root → … → current agent). */
  agentStack: string[];
  input: unknown;
  decision: unknown;
  rationale: string | null;
  output: unknown;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  /** "ok" | "error" */
  status: string;
  error: string | null;
  /** Link back to the observability span for this decision. */
  spanId: string | null;
  startedAt: PyDateTime;
  /** The exact messages sent to the LLM (LLM_CALL steps with DECISION_TRACE_CHECKPOINT on). */
  messagesSnapshot: Record<string, unknown>[] | null;
  /** Data-sensitivity labels (sorted) active going into this step. */
  dataLabels: string[];

  constructor(init: DecisionStepInit) {
    this.stepId = init.stepId;
    this.kind = init.kind;
    this.agentName = init.agentName;
    this.turn = or(init.turn, 0);
    this.parentId = or(init.parentId, null);
    this.agentStack = or(init.agentStack, []);
    this.input = or(init.input, null);
    this.decision = or(init.decision, null);
    this.rationale = or(init.rationale, null);
    this.output = or(init.output, null);
    this.promptTokens = or(init.promptTokens, 0);
    this.completionTokens = or(init.completionTokens, 0);
    this.totalTokens = or(init.totalTokens, 0);
    this.latencyMs = or(init.latencyMs, 0);
    this.status = or(init.status, "ok");
    this.error = or(init.error, null);
    this.spanId = or(init.spanId, null);
    this.startedAt = init.startedAt ?? PyDateTime.now();
    this.messagesSnapshot = or(init.messagesSnapshot, null);
    this.dataLabels = or(init.dataLabels, []);
  }

  /** The snake_case wire dict in field order (containers deep-copied, as `asdict` does). */
  toDict(): Record<string, unknown> {
    const self = this as unknown as Record<string, unknown>;
    const d: Record<string, unknown> = {};
    for (const [snake, camel] of STEP_FIELDS) d[snake] = deepCopy(self[camel]);
    d.started_at = this.startedAt.isoformat();
    return d;
  }

  /** Parse a wire dict; unknown keys throw `TypeError`, an unknown kind `ValueError`. */
  static fromDict(data: Record<string, unknown>): DecisionStep {
    const d = deepCopy(data);
    if (typeof d.kind === "string") d.kind = parseStepKind(d.kind);
    if (typeof d.started_at === "string") d.started_at = PyDateTime.fromisoformat(d.started_at);
    return new DecisionStep(fromKwargs("DecisionStep", STEP_FIELDS, 3, d) as never);
  }

  /** A copy with content (`input`/`output`/`rationale`) replaced by `marker` and no snapshot. */
  redactedCopy(marker: string): DecisionStep {
    return new DecisionStep({
      ...this,
      input: this.input !== null ? marker : null,
      output: this.output !== null ? marker : null,
      rationale: this.rationale !== null ? marker : null,
      messagesSnapshot: null,
    });
  }
}

const TRACE_FIELDS = [
  ["run_id", "runId"],
  ["root_agent", "rootAgent"],
  ["schema_version", "schemaVersion"],
  ["user_query", "userQuery"],
  ["final_response", "finalResponse"],
  ["status", "status"],
  ["steps", "steps"],
  ["handoff_chain", "handoffChain"],
  ["created_at", "createdAt"],
  ["completed_at", "completedAt"],
  ["parent_run_id", "parentRunId"],
  ["forked_from_step", "forkedFromStep"],
  ["edit", "edit"],
] as const;

/** Constructor fields of {@link DecisionTrace}; omitted ones take the Python defaults. */
export interface DecisionTraceInit {
  runId: string;
  rootAgent: string;
  schemaVersion?: number;
  userQuery?: string;
  finalResponse?: string;
  status?: string;
  steps?: DecisionStep[];
  handoffChain?: string[];
  createdAt?: PyDateTime;
  completedAt?: PyDateTime | null;
  parentRunId?: string | null;
  forkedFromStep?: string | null;
  edit?: Record<string, unknown> | null;
}

/** The trace's derived metrics. */
export interface TraceMetrics {
  step_count: number;
  turn_count: number;
  total_tokens: number;
  total_latency_ms: number;
  error_count: number;
  agents: string[];
}

/** The ordered, tree-structured record of a single run. */
export class DecisionTrace {
  runId: string;
  rootAgent: string;
  schemaVersion: number;
  userQuery: string;
  finalResponse: string;
  /** Mirrors the ResponseStatus value. */
  status: string;
  steps: DecisionStep[];
  handoffChain: string[];
  createdAt: PyDateTime;
  completedAt: PyDateTime | null;
  /** Fork lineage; null for original runs. */
  parentRunId: string | null;
  forkedFromStep: string | null;
  edit: Record<string, unknown> | null;

  constructor(init: DecisionTraceInit) {
    this.runId = init.runId;
    this.rootAgent = init.rootAgent;
    this.schemaVersion = or(init.schemaVersion, SCHEMA_VERSION);
    this.userQuery = or(init.userQuery, "");
    this.finalResponse = or(init.finalResponse, "");
    this.status = or(init.status, "success");
    this.steps = or(init.steps, []);
    this.handoffChain = or(init.handoffChain, []);
    this.createdAt = init.createdAt ?? PyDateTime.now();
    this.completedAt = or(init.completedAt, null);
    this.parentRunId = or(init.parentRunId, null);
    this.forkedFromStep = or(init.forkedFromStep, null);
    this.edit = or(init.edit, null);
  }

  /** Append a step and return it (so callers can keep its id). */
  add(step: DecisionStep): DecisionStep {
    this.steps.push(step);
    return step;
  }

  /**
   * A copy with sensitive content blanked for persistence (data-label `telemetry` policy): keeps
   * the skeleton (steps, decisions, tokens, timings, lineage, data_labels).
   */
  redactedCopy(policyName?: string | null): DecisionTrace {
    const marker = redactionMarker(policyName);
    return new DecisionTrace({
      ...this,
      userQuery: this.userQuery ? marker : "",
      finalResponse: this.finalResponse ? marker : "",
      steps: this.steps.map((s) => s.redactedCopy(marker)),
    });
  }

  metrics(): TraceMetrics {
    const s = this.steps;
    return {
      step_count: s.length,
      turn_count: s.length ? Math.max(...s.map((x) => x.turn)) : 0,
      total_tokens: s.reduce((n, x) => n + x.totalTokens, 0),
      total_latency_ms: s.reduce((n, x) => n + x.latencyMs, 0),
      error_count: s.filter((x) => x.status === "error").length,
      agents: [...new Set(s.map((x) => x.agentName).filter(Boolean))].sort(compareCodePoints),
    };
  }

  /** The wire dict (§3.3 key order). `detail` is kept for API parity; it always serialises in full. */
  toDict(_detail: TraceDetail = TraceDetail.FULL): Record<string, unknown> {
    return {
      run_id: this.runId,
      root_agent: this.rootAgent,
      schema_version: this.schemaVersion,
      user_query: this.userQuery,
      final_response: this.finalResponse,
      status: this.status,
      handoff_chain: this.handoffChain,
      created_at: this.createdAt.isoformat(),
      completed_at: this.completedAt ? this.completedAt.isoformat() : null,
      parent_run_id: this.parentRunId,
      forked_from_step: this.forkedFromStep,
      edit: this.edit,
      steps: this.steps.map((s) => s.toDict()),
      metrics: this.metrics(),
    };
  }

  /** Parse a wire dict (`metrics` is derived and dropped); unknown keys throw `TypeError`. */
  static fromDict(data: Record<string, unknown>): DecisionTrace {
    const d = deepCopy(data);
    delete d.metrics;
    const raw = (Object.hasOwn(d, "steps") ? d.steps : []) as Record<string, unknown>[];
    delete d.steps;
    const steps = raw.map((s) => DecisionStep.fromDict(s));
    if (typeof d.created_at === "string") d.created_at = PyDateTime.fromisoformat(d.created_at);
    if (typeof d.completed_at === "string") {
      d.completed_at = PyDateTime.fromisoformat(d.completed_at);
    }
    return new DecisionTrace({
      ...(fromKwargs("DecisionTrace", TRACE_FIELDS, 2, d) as unknown as DecisionTraceInit),
      steps,
    });
  }
}
