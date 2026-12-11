// Port of continuum/temporal/types.py: the Temporal payload models as zod schemas.
// `X.parse(data)` is pydantic's `X.model_validate(data)`; the output always has every field (nulls
// included), so payloads match pydantic_data_converter's `json/plain` output key for key.
// Wire fields keep their snake_case names. Unknown keys are dropped (pydantic extra="ignore").
import { pyIsoNow, pyStr } from "@shyftlabs/continuum-core";
import { z } from "zod";
import type { AgentResponseLike } from "./agent.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LAX_INT = /^\s*[+-]?\d+(?:_\d+)*(?:\.0+)?\s*$/;

/**
 * Pydantic lax-mode int coercion: bools, integral floats and numeric strings ("300", " 1_000 ",
 * "3.00") become ints; anything else is passed on for zod to reject.
 * shortcut: ints beyond Number.MAX_SAFE_INTEGER are rejected (Python accepts them); no payload uses them.
 */
function laxInt(v: unknown): unknown {
  if (typeof v === "boolean") return Number(v);
  if (typeof v === "string" && LAX_INT.test(v)) return Number(v.replaceAll("_", ""));
  return v;
}

const int = (schema: z.ZodNumber = z.number()) =>
  z.preprocess(laxInt, schema.int().safe()) as z.ZodType<number, z.ZodTypeDef, unknown>;
const str = z.string();
const nullableStr = z.string().nullable().default(null);
const dict = z.record(z.unknown()).default(() => ({}));
const strList = z.array(z.string()).default(() => []);

/** `str(v)` of a step `type` value; Python prints `None` for a missing key. */
const typeText = (v: unknown): string => pyStr(v === undefined ? null : v);

/** Python type name, for the AttributeError text of `parse_step(<non-dict>)`. */
function pyTypeName(v: unknown): string {
  if (v == null) return "NoneType";
  if (typeof v === "string") return "str";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (Array.isArray(v)) return "list";
  return "dict";
}

type Model<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

// ---------------------------------------------------------------------------
// Step types
// ---------------------------------------------------------------------------

export const StepType = {
  AGENT: "agent",
  APPROVAL: "approval",
  PARALLEL: "parallel",
  CONDITIONAL: "conditional",
  WAIT: "wait",
} as const;
export type StepType = (typeof StepType)[keyof typeof StepType];

export interface AgentStep {
  type: "agent";
  agent_name: string;
  input: string | null;
  timeout: number;
  retries: number;
  metadata: Record<string, unknown>;
}
export const AgentStep: Model<AgentStep> = z.object({
  type: z.literal("agent").default("agent"),
  agent_name: str,
  input: nullableStr,
  timeout: int().default(300),
  retries: int().default(3),
  metadata: dict,
});

export interface ApprovalStep {
  type: "approval";
  description: string;
  approvers: string[];
  timeout: number;
  auto_approve_if: string | null;
}
export const ApprovalStep: Model<ApprovalStep> = z.object({
  type: z.literal("approval").default("approval"),
  description: str,
  approvers: strList,
  timeout: int().default(86400),
  auto_approve_if: nullableStr,
});

export interface ParallelStep {
  type: "parallel";
  agents: AgentStep[];
  merge_strategy: string;
}
export const ParallelStep: Model<ParallelStep> = z.object({
  type: z.literal("parallel").default("parallel"),
  agents: z.array(AgentStep),
  merge_strategy: str.default("concatenate"),
});

export interface ConditionalStep {
  type: "conditional";
  condition_agent: string;
  condition_input: string | null;
  if_true: Record<string, unknown>[];
  if_false: Record<string, unknown>[];
  timeout: number;
  retries: number;
  metadata: Record<string, unknown>;
}
export const ConditionalStep: Model<ConditionalStep> = z.object({
  type: z.literal("conditional").default("conditional"),
  condition_agent: str,
  condition_input: nullableStr,
  if_true: z.array(z.record(z.unknown())).default(() => []),
  if_false: z.array(z.record(z.unknown())).default(() => []),
  timeout: int().default(300),
  retries: int().default(3),
  metadata: dict,
});

export interface WaitStep {
  type: "wait";
  duration_seconds: number;
}
export const WaitStep: Model<WaitStep> = z.object({
  type: z.literal("wait").default("wait"),
  duration_seconds: int(
    z
      .number()
      .min(1)
      .max(86400 * 7),
  ), // Min 1s, max 7 days
});

export type WorkflowStep = AgentStep | ApprovalStep | ParallelStep | ConditionalStep | WaitStep;

const STEP_MODELS: Record<string, Model<WorkflowStep>> = {
  agent: AgentStep,
  approval: ApprovalStep,
  parallel: ParallelStep,
  conditional: ConditionalStep,
  wait: WaitStep,
};

/** Parse a serialized step dict into the appropriate step model. */
export function parseStep(data: unknown): WorkflowStep {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new TypeError(`'${pyTypeName(data)}' object has no attribute 'get'`);
  }
  const stepType = (data as Record<string, unknown>).type;
  const model =
    typeof stepType === "string" && Object.hasOwn(STEP_MODELS, stepType)
      ? STEP_MODELS[stepType]
      : undefined;
  if (!model) {
    throw new Error(`Unknown step type: ${typeText(stepType)}`);
  }
  return model.parse(data);
}

// ---------------------------------------------------------------------------
// Activity params / results
// ---------------------------------------------------------------------------

export interface AgentActivityParams {
  agent_name: string;
  input: string;
  session_id: string | null;
  user_id: string | null;
  metadata: Record<string, unknown>;
  tags: string[];
}
export const AgentActivityParams: Model<AgentActivityParams> = z.object({
  agent_name: str,
  input: str,
  session_id: nullableStr,
  user_id: nullableStr,
  metadata: dict,
  tags: strList,
});

export interface AgentActivityResult {
  content: string;
  status: string;
  structured_output: Record<string, unknown> | null;
  usage: Record<string, number>;
  agents_used: string[];
  error: string | null;
}
const agentActivityResult: Model<AgentActivityResult> = z.object({
  content: str,
  status: str,
  structured_output: z.record(z.unknown()).nullable().default(null),
  usage: z.record(int()).default(() => ({})),
  agents_used: strList,
  error: nullableStr,
});

/** Python `int(x or 0)`. */
const intOr0 = (x: number | null | undefined): number => Math.trunc(Number(x || 0));

/** Create from an AgentResponse. */
function fromAgentResponse(resp: AgentResponseLike): AgentActivityResult {
  const usage: Record<string, number> = {};
  if (resp.usage != null) {
    usage.prompt_tokens = intOr0(resp.usage.prompt_tokens);
    usage.completion_tokens = intOr0(resp.usage.completion_tokens);
    usage.total_tokens = intOr0(resp.usage.total_tokens);
  }
  const s = resp.status;
  return agentActivityResult.parse({
    content: resp.content || "",
    status: typeof s === "object" && s !== null && "value" in s ? s.value : String(s),
    structured_output: resp.structured_output ?? null,
    usage,
    agents_used: resp.agents_used ? [...resp.agents_used] : [],
    error: resp.error ?? null,
  });
}

export const AgentActivityResult: Model<AgentActivityResult> & {
  fromAgentResponse: typeof fromAgentResponse;
} = Object.assign(agentActivityResult, { fromAgentResponse });

export interface NotificationParams {
  type: string;
  payload: Record<string, unknown>;
}
export const NotificationParams: Model<NotificationParams> = z.object({
  type: str,
  payload: dict,
});

// ---------------------------------------------------------------------------
// Approval types
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
  request_id: string;
  workflow_id: string;
  step_index: number;
  description: string;
  context: string | null;
  approvers: string[];
  timeout: number;
  created_at: string;
}
export const ApprovalRequest: Model<ApprovalRequest> = z.object({
  request_id: str,
  workflow_id: str,
  step_index: int(),
  description: str,
  context: nullableStr,
  approvers: strList,
  timeout: int().default(86400),
  created_at: str.default(pyIsoNow),
});

export interface ApprovalDecision {
  request_id: string;
  /** "approved", "rejected", "escalated" */
  decision: string;
  decided_by: string;
  reason: string | null;
  decided_at: string;
}
export const ApprovalDecision: Model<ApprovalDecision> = z.object({
  request_id: str,
  decision: str,
  decided_by: str,
  reason: nullableStr,
  decided_at: str.default(pyIsoNow),
});

/**
 * Return true if `decision` may be accepted for `step`: an empty `approvers` list is unrestricted,
 * `escalated` decisions are always allowed (escalation re-routes rather than decides), and otherwise
 * `decided_by` must be in `approvers` (exact match). This gates approvals and rejections alike.
 */
export function isAuthorized(
  step: Pick<ApprovalStep, "approvers">,
  decision: Pick<ApprovalDecision, "decision" | "decided_by">,
): boolean {
  if (step.approvers.length === 0) return true;
  if (decision.decision === "escalated") return true;
  return step.approvers.includes(decision.decided_by);
}

// ---------------------------------------------------------------------------
// Workflow input / output
// ---------------------------------------------------------------------------

/** 2M code points max (Python `max_length` counts code points), to stay within Temporal gRPC limits. */
const MAX_INITIAL_INPUT = 2_000_000;

/** Code points without building an array: a surrogate pair counts once, a lone surrogate once. */
function codePointCount(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length - 1; i++) {
    const hi = s.charCodeAt(i);
    const lo = s.charCodeAt(i + 1);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      n--;
      i++;
    }
  }
  return n;
}

export interface WorkflowInput {
  steps: Record<string, unknown>[];
  initial_input: string;
  session_id: string | null;
  user_id: string | null;
  metadata: Record<string, unknown>;
}
export const WorkflowInput: Model<WorkflowInput> = z.object({
  steps: z.array(z.record(z.unknown())),
  initial_input: str.refine(
    (s) => s.length <= MAX_INITIAL_INPUT || codePointCount(s) <= MAX_INITIAL_INPUT,
    { message: `String should have at most ${MAX_INITIAL_INPUT} characters` },
  ),
  session_id: nullableStr,
  user_id: nullableStr,
  metadata: dict,
});

export interface WorkflowResult {
  /** completed, rejected, timed_out, failed, cancelled */
  status: string;
  content: string | null;
  step_results: AgentActivityResult[];
  approval_decisions: ApprovalDecision[];
  error: string | null;
}
export const WorkflowResult: Model<WorkflowResult> = z.object({
  status: str,
  content: nullableStr,
  step_results: z.array(AgentActivityResult).default(() => []),
  approval_decisions: z.array(ApprovalDecision).default(() => []),
  error: nullableStr,
});
