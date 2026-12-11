// Port of continuum/tools/executor.py: configuration, rate limiter, context-variable names and the
// aggregated unreviewed-server refusal. ToolExecutor itself is in tool-executor.ts.
import { getLogger, logContent, logOpts, pyRepr, pyStr } from "@shyftlabs/continuum-core";
import type { ChatMessage } from "@shyftlabs/continuum-llm";
import { MCPServerUnreviewedError } from "./exceptions.js";
import { ToolAccessDeniedError, ToolApprovalDeniedError } from "./tool-executor-approval.js";

const executorLogger = getLogger("continuum.tools.executor");

/** A `role: "tool"` message answering one tool call. */
export const toolMessage = (content: string, toolCallId: string): ChatMessage => ({
  role: "tool",
  content,
  tool_call_id: toolCallId,
});

/** Common variable names that are auto-captured and injected. */
export const COMMON_CONTEXT_VARIABLES: ReadonlySet<string> = new Set([
  "session_id",
  "sessionId",
  "session",
  "auth_token",
  "token",
  "access_token",
  "authToken",
  "user_id",
  "userId",
  "merchant_id",
  "merchantId",
  "store_id",
  "storeId",
]);

/** Variable names whose captured values are masked when persisted and logged. */
export const SENSITIVE_CONTEXT_VARIABLES: ReadonlySet<string> = new Set([
  "auth_token",
  "token",
  "access_token",
  "authToken",
  "bearer",
]);

/** Constructor fields of {@link ToolExecutorConfig}. */
export interface ToolExecutorConfigInit {
  /** Maximum number of concurrent tool calls (default 5). */
  maxConcurrentCalls?: number;
  /** Maximum tool calls per second; 0 disables (default 10.0). */
  rateLimitPerSecond?: number;
  /** Timeout for individual tool calls, in seconds (default 30.0). */
  timeoutSeconds?: number;
}

/** Configuration for the ToolExecutor. */
export class ToolExecutorConfig {
  maxConcurrentCalls: number;
  rateLimitPerSecond: number;
  timeoutSeconds: number;

  constructor(init: ToolExecutorConfigInit = {}) {
    this.maxConcurrentCalls = init.maxConcurrentCalls ?? 5;
    this.rateLimitPerSecond = init.rateLimitPerSecond ?? 10.0;
    this.timeoutSeconds = init.timeoutSeconds ?? 30.0;
  }
}

const sleep = (seconds: number) => new Promise((r) => setTimeout(r, seconds * 1000));

/** Token bucket rate limiter for controlling tool call frequency. */
export class RateLimiter {
  ratePerSecond: number;
  tokens: number;
  lastUpdate: number | null = null;

  constructor(ratePerSecond: number) {
    this.ratePerSecond = ratePerSecond;
    this.tokens = ratePerSecond;
  }

  /** Acquire a token, waiting if necessary; tokens are replenished at `ratePerSecond`. */
  async acquire(): Promise<void> {
    if (this.ratePerSecond <= 0) return;
    // Synchronous up to the sleep, so no lock is needed (Python computes this under one).
    const now = performance.now() / 1000;
    if (this.lastUpdate === null) {
      this.lastUpdate = now;
      this.tokens -= 1;
      return;
    }
    const elapsed = now - this.lastUpdate;
    this.lastUpdate = now;
    this.tokens = Math.min(this.ratePerSecond, this.tokens + elapsed * this.ratePerSecond);
    let wait = 0;
    if (this.tokens < 1) {
      wait = (1 - this.tokens) / this.ratePerSecond;
      this.tokens = 0;
    } else {
      this.tokens -= 1;
    }
    if (wait > 0) await sleep(wait);
  }
}

/** `asyncio.Semaphore`: at most `permits` holders; waiters are served in order. */
export class Semaphore {
  private permits: number;
  private readonly waiters: (() => void)[] = [];

  constructor(permits: number) {
    this.permits = permits;
  }

  /** Run `fn` while holding a permit. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.permits > 0) this.permits -= 1;
    else await new Promise<void>((r) => this.waiters.push(r));
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.permits += 1;
    }
  }
}

/**
 * One refusal naming every unreviewed server, with each one's own commands. `server_name` keeps
 * the first (existing handlers read it); `server_names` carries the full list.
 */
export function combinedUnreviewedError(
  errors: readonly MCPServerUnreviewedError[],
): MCPServerUnreviewedError {
  const names = errors.map((e) => pyStr(e.context.server_name ?? null));
  const blocks = errors.map((e) => e.commands || e.message);
  const message =
    `${errors.length} MCP servers have no approved catalogue: ${pyRepr(names)}. Tool ` +
    "descriptions reach the model's prompt verbatim and can instruct it.\n\n" +
    "Read each server's catalogue, then accept it:\n\n" +
    blocks.join("\n\n") +
    "\n\nSwap `--all` for `--tool NAME` (repeatable) to accept only some.\n" +
    "Or set ToolTrustConfig(on_unreviewed='allow') to accept unreviewed " +
    "servers (not recommended).";
  return new MCPServerUnreviewedError(message, {
    serverName: names[0] ?? null,
    context: { server_names: names },
  });
}

/**
 * The tool-message content for an exception that escaped `executeToolCall`. A governance refusal
 * (policy or approval) is a designed outcome: logged at INFO and handed to the model to relay.
 */
export function refusalContent(result: Error, name: string): string {
  let content: string;
  if (result instanceof ToolApprovalDeniedError) {
    executorLogger.info("Tool '%s' was not approved: %s", name, logContent(result));
    const reason = (result.context.reason as string | undefined) ?? "";
    const reviewer = (result.context.reviewer as string | undefined) ?? "";
    if (result.context.deferred) {
      // PENDING, not DENIED: a user told "refused" does not go looking for an approver.
      content = `APPROVAL PENDING: '${name}' has been sent for approval`;
      content += reason ? `. ${reason}` : ".";
      content +=
        " It has NOT been performed. Tell the user it is awaiting approval and that they should ask again once it has been reviewed.";
    } else {
      content = `APPROVAL DENIED: '${name}' was not approved`;
      if (reviewer) content += ` by ${reviewer}`;
      content += reason ? `. ${reason}` : ".";
      content += " Inform the user this action needs approval and was not performed.";
    }
  } else if (result instanceof ToolAccessDeniedError) {
    executorLogger.info("Tool '%s' denied by policy: %s", name, logContent(result));
    const denial = (result.context.denial_message as string | undefined) ?? "";
    content = denial
      ? `POLICY DENIED: ${denial}`
      : `POLICY DENIED: '${name}' was blocked by policy '${(result.context.policy_name as string | undefined) ?? "unknown"}'. Inform the user this operation is not permitted.`;
  } else {
    executorLogger.error("Tool call '%s' failed: %s", name, result, logOpts({ excInfo: result }));
    content = `Error executing tool '${name}': ${pyStr(result)}`;
  }
  return content;
}
