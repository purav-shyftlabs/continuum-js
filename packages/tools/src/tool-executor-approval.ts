// STUB owned by 01-WP1 (agent/exceptions.py: AgentToolError, ToolAccessDeniedError,
// ToolApprovalDeniedError) and 01-WP2 (agent/approval.py: ToolApprovalRequest/Decision/Settings,
// needs_approval, request_approval). @shyftlabs/continuum-agent depends on @shyftlabs/continuum-tools, so the executor
// cannot import it; when those WPs land they move these into core or re-export them from here, so
// one implementation (and one approval lock) remains. Behaviour follows spec 01 sections 3.2-3.3.
import {
  AgentError,
  type AgentErrorOptions,
  fnmatch,
  getLogger,
  POLICY_DENIED,
  pyFloatRepr,
  pyStr,
} from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.agent.approval");

/** Raised when a tool call fails during agent execution. */
export class AgentToolError extends AgentError {
  static {
    AgentToolError.prototype.name = "AgentToolError";
  }
  toolName: string | null;
  toolArgs: Record<string, unknown> | null;

  constructor(
    message: string,
    options: AgentErrorOptions & {
      toolName?: string | null;
      toolArgs?: Record<string, unknown> | null;
    } = {},
  ) {
    const { toolName = null, toolArgs = null, ...rest } = options;
    super(message, rest);
    this.toolName = toolName;
    this.toolArgs = toolArgs;
    if (toolName) this.context.tool_name = toolName;
    if (toolArgs && Object.keys(toolArgs).length > 0) this.context.tool_args = toolArgs;
  }
}

/** Raised when an access policy denies a tool call: an expected governance outcome. */
export class ToolAccessDeniedError extends AgentToolError {
  static {
    ToolAccessDeniedError.prototype.name = "ToolAccessDeniedError";
    Object.defineProperty(ToolAccessDeniedError.prototype, POLICY_DENIED, { value: true });
  }

  constructor(
    options: AgentErrorOptions & {
      toolName: string;
      policyName?: string | null;
      subject?: string | null;
      denialMessage?: string;
    },
  ) {
    const { toolName, policyName, subject, denialMessage = "", ...rest } = options;
    let message = `Access denied: tool '${toolName}' is blocked by policy`;
    if (policyName) message += ` '${policyName}'`;
    super(message, { ...rest, toolName });
    if (policyName) this.context.policy_name = policyName;
    if (subject) this.context.subject = subject;
    if (denialMessage) this.context.denial_message = denialMessage;
  }
}

/** Raised when a person declined a tool call, nobody answered in time, or it was deferred. */
export class ToolApprovalDeniedError extends AgentToolError {
  static {
    ToolApprovalDeniedError.prototype.name = "ToolApprovalDeniedError";
    Object.defineProperty(ToolApprovalDeniedError.prototype, POLICY_DENIED, { value: true });
  }

  constructor(
    options: AgentErrorOptions & {
      toolName: string;
      reviewer?: string | null;
      reason?: string | null;
      deferred?: boolean;
    },
  ) {
    const { toolName, reviewer, reason, deferred = false, ...rest } = options;
    let message = `Approval denied: tool '${toolName}' ${deferred ? "is awaiting approval" : "was not approved"}`;
    if (reviewer) message += ` by ${reviewer}`;
    if (reason) message += ` (${reason})`;
    super(message, { ...rest, toolName });
    if (reviewer) this.context.reviewer = reviewer;
    if (reason) this.context.reason = reason;
    // Read by the executor to say PENDING rather than DENIED.
    if (deferred) this.context.deferred = true;
  }
}

/** What a reviewer is shown before a call goes ahead (frozen, as the Python dataclass). */
export class ToolApprovalRequest {
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly agentName: string;
  readonly runId: string | null;
  readonly dataLabels: ReadonlySet<string>;

  constructor(init: {
    toolName: string;
    arguments: Record<string, unknown>;
    agentName: string;
    runId?: string | null;
    dataLabels?: ReadonlySet<string>;
  }) {
    this.toolName = init.toolName;
    this.arguments = init.arguments;
    this.agentName = init.agentName;
    this.runId = init.runId ?? null;
    this.dataLabels = init.dataLabels ?? new Set();
    Object.freeze(this);
  }
}

/** Approved, refused, or deferred. A plain object literal is NOT a decision: it is denied. */
export class ToolApprovalDecision {
  readonly approved: boolean;
  readonly reviewer: string | null;
  readonly reason: string | null;
  readonly deferred: boolean;

  constructor(init: {
    approved: boolean;
    reviewer?: string | null;
    reason?: string | null;
    deferred?: boolean;
  }) {
    this.approved = init.approved;
    this.reviewer = init.reviewer ?? null;
    this.reason = init.reason ?? null;
    this.deferred = init.deferred ?? false;
    if (this.approved && this.deferred) {
      throw Object.assign(
        new Error(
          "a decision cannot be both approved and deferred: either the call proceeds now or it does not, and allowing both would leave the executor guessing which was meant",
        ),
        { name: "ValueError" },
      );
    }
    Object.freeze(this);
  }
}

/** Asks a reviewer; the signal aborts when the gate stops waiting (JS cannot cancel the promise). */
export type ToolApprovalHandler = (
  request: ToolApprovalRequest,
  signal?: AbortSignal,
) => Promise<ToolApprovalDecision>;

/** Is `toolName` one the operator asked to be approved? (fnmatch, as policy resources.) */
export function needsApproval(toolName: string, declared: Iterable<string>): boolean {
  for (const pattern of declared) if (fnmatch(toolName, pattern)) return true;
  return false;
}

/** What the executor needs to run the gate for one agent. */
export class ToolApprovalSettings {
  readonly tools: ReadonlySet<string>;
  readonly handler: ToolApprovalHandler | null;
  readonly timeout: number;
  readonly agentName: string;

  constructor(
    init: {
      tools?: Iterable<string>;
      handler?: ToolApprovalHandler | null;
      timeout?: number;
      agentName?: string;
    } = {},
  ) {
    this.tools = new Set(init.tools ?? []);
    this.handler = init.handler ?? null;
    this.timeout = init.timeout ?? 30.0;
    this.agentName = init.agentName ?? "";
    Object.freeze(this);
  }

  covers(toolName: string): boolean {
    return needsApproval(toolName, this.tools);
  }
}

const MAX_DELAY_MS = 2 ** 31 - 1;

// One reviewer prompt at a time (Python: an asyncio.Lock per loop; JS has one loop).
let askQueue: Promise<unknown> = Promise.resolve();

async function askWithTimeout(
  request: ToolApprovalRequest,
  handler: ToolApprovalHandler,
  timeout: number,
): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timeout");
  try {
    const result = await Promise.race([
      handler(request, controller.signal),
      new Promise((resolve) => {
        // setTimeout clamps delays above 2^31-1 ms to 1 ms; chain timers so long (or infinite) waits hold.
        const arm = (ms: number): void => {
          timer = setTimeout(
            () => (ms > MAX_DELAY_MS ? arm(ms - MAX_DELAY_MS) : resolve(timedOut)),
            Math.min(ms, MAX_DELAY_MS),
          );
        };
        arm(timeout * 1000);
      }),
    ]);
    if (result !== timedOut) return result;
    controller.abort();
    logger.warning(
      "Tool approval timed out after %ss for '%s' — denying",
      pyFloatRepr(timeout),
      request.toolName,
    );
    return new ToolApprovalDecision({
      approved: false,
      reason: `No reviewer responded within ${pyFloatRepr(timeout)}s (timed out).`,
    });
  } catch (e) {
    const name = e instanceof Error ? e.name : typeof e;
    logger.error(
      "Tool approval handler raised (%s: %s) for '%s' — denying",
      name,
      e,
      request.toolName,
    );
    return new ToolApprovalDecision({ approved: false, reason: `${name}: ${pyStr(e)}` });
  } finally {
    clearTimeout(timer);
  }
}

/** Ask, and fail closed on anything that is not an explicit {@link ToolApprovalDecision}. */
export async function requestApproval(
  request: ToolApprovalRequest,
  handler: ToolApprovalHandler,
  timeout: number,
): Promise<ToolApprovalDecision> {
  const asked = askQueue.then(() => askWithTimeout(request, handler, timeout));
  askQueue = asked.catch(() => undefined);
  const decision = await asked;
  if (!(decision instanceof ToolApprovalDecision)) {
    logger.error(
      "Tool approval handler returned %s, not a ToolApprovalDecision, for '%s' — denying",
      decision === null || decision === undefined
        ? "NoneType"
        : ((decision as object).constructor?.name ?? typeof decision),
      request.toolName,
    );
    return new ToolApprovalDecision({
      approved: false,
      reason: "The approval handler did not return a ToolApprovalDecision.",
    });
  }
  return decision;
}
