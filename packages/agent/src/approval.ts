// Port of continuum/agent/approval.py: a human-in-the-loop gate before a declared tool call
// (security finding F7). Every failure path denies: a handler that throws, one that never
// answers, and one that returns anything but a ToolApprovalDecision.
//
// The request/decision/settings types, needsApproval and requestApproval live in @shyftlabs/continuum-tools
// (the ToolExecutor runs the gate and @shyftlabs/continuum-agent depends on @shyftlabs/continuum-tools, not the reverse);
// they are re-exported here so there is one implementation and one approval lock.
import { compareCodePoints, getLogger } from "@shyftlabs/continuum-core";
import { type ToolApprovalHandler, ToolApprovalSettings } from "@shyftlabs/continuum-tools";

export {
  needsApproval,
  requestApproval,
  ToolApprovalDecision,
  type ToolApprovalHandler,
  ToolApprovalRequest,
  ToolApprovalSettings,
} from "@shyftlabs/continuum-tools";

const logger = getLogger("continuum.agent.approval");

const warnedAgents = new Set<string>();
const warnedTaintRule = new Set<string>();

/** @internal Forget which agents were warned (tests only). */
export function __resetApprovalStateForTests(): void {
  warnedAgents.clear();
  warnedTaintRule.clear();
}

/** The agent fields the gate reads (a BaseAgent, or any object of that shape). */
export interface ApprovalAgentLike {
  name?: string;
  config?: {
    toolApproval?: Iterable<string> | null;
    approvalHandler?: ToolApprovalHandler | null;
    approvalTimeout?: number;
    toolDataLabels?: Record<string, unknown> | null;
  } | null;
  memoryConfig?: { scopeDataLabels?: Record<string, unknown> | null } | null;
}

/** Python `float(x)` for the timeout: a number (or bool) only; anything else raises. */
function toFloat(x: unknown): number {
  if (typeof x === "number") return x;
  if (typeof x === "boolean") return Number(x);
  throw Object.assign(new Error("float() argument must be a string or a real number"), {
    name: "TypeError",
  });
}

/** Python truthiness of a config value (an empty dict/set/list is false). */
function truthy(v: unknown): boolean {
  if (v instanceof Set || v instanceof Map) return v.size > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object" && v !== null) return Object.keys(v).length > 0;
  return Boolean(v);
}

/**
 * Read an agent's approval configuration into what the executor needs.
 *
 * Returns `null` when the agent declares no tools, so an app that never enabled this pays nothing
 * per call. Deliberately returns settings when tools ARE declared but no handler is wired: that
 * configuration must reach the gate precisely because it is broken, so the gate refuses and says
 * so. Returning `null` would turn "declared but unwired" into "silently ungated".
 */
export function buildApprovalSettings(agent: ApprovalAgentLike): ToolApprovalSettings | null {
  const config = agent.config;
  if (config === null || config === undefined) return null;
  const declared = new Set(config.toolApproval ?? []);
  if (declared.size === 0) return null;

  const handler = config.approvalHandler ?? null;
  const agentName = agent.name ?? "";
  warnIfApprovalUnwired(agentName, declared, handler);
  warnIfTaintRuleUnfed(agent, handler);
  return new ToolApprovalSettings({
    tools: declared,
    handler,
    timeout: "approvalTimeout" in config ? toFloat(config.approvalTimeout) : 30.0,
    agentName,
  });
}

/**
 * Say once that tools are declared for approval with nobody to ask. Declaring without wiring
 * fails by doing nothing, which is the failure mode nobody notices.
 */
export function warnIfApprovalUnwired(
  agentName: string,
  declared: Iterable<string>,
  handler: ToolApprovalHandler | null | undefined,
): void {
  const tools = [...declared];
  if (tools.length === 0 || (handler !== null && handler !== undefined)) return;
  if (warnedAgents.has(agentName)) return;
  warnedAgents.add(agentName);
  logger.warning(
    "Agent '%s' declares tool_approval=%s but no approval_handler, so those tools " +
      "run WITHOUT being approved. Set AgentConfig(approval_handler=...) or clear " +
      "tool_approval — a gate wired to nobody is worse than none, because it reads " +
      "as protection.",
    agentName,
    [...new Set(tools)].sort(compareCodePoints),
  );
}

/**
 * Say once that a handler's taint rule has no labels to read. A handler that refuses to
 * auto-approve in a labelled run exposes `taintRuleLabels`; an agent that declares no label
 * sources gets a rule that never fires.
 */
export function warnIfTaintRuleUnfed(
  agent: ApprovalAgentLike,
  handler: ToolApprovalHandler | null | undefined,
): void {
  // Strict type check, not truthiness: a proxy answers any property with a truthy object.
  const labels = (handler as { taintRuleLabels?: unknown } | null | undefined)?.taintRuleLabels;
  if (!(labels instanceof Set) || labels.size === 0) return;
  if (truthy(agent.config?.toolDataLabels) || truthy(agent.memoryConfig?.scopeDataLabels)) return;
  const agentName = agent.name ?? "";
  if (warnedTaintRule.has(agentName)) return;
  warnedTaintRule.add(agentName);
  logger.warning(
    "Agent '%s' uses an approval handler that refuses to auto-approve in a run " +
      "carrying data labels, but declares no data label sources (tool_data_labels, " +
      "scope_data_labels). Unless its runs are seeded with data labels, that rule never " +
      "fires: a run that read untrusted content looks clean to it. Declare which tools " +
      "return untrusted content, e.g. tool_data_labels={'fetch_url': {'untrusted'}}.",
    agentName,
  );
}
