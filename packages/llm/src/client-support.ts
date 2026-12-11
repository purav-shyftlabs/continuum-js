// LLMClient support (continuum/llm/client.py): the RPM rate limiter, the total-deadline runner, the
// chat option types and the span-input mapper. Split from client.ts to keep files small.
import { getLogger, type PolicyStore, pyFixed, pyStr } from "@shyftlabs/continuum-core";
import type { LLMConfig } from "./config.js";
import type { PriorityDispatcher, TwoLevelDispatcher } from "./dispatcher.js";
import { LLMTimeoutError } from "./exceptions.js";
import type { ProviderToolChoice } from "./providers/base.js";
import type { ChatMessage, ToolDefinition } from "./types.js";

const logger = getLogger("continuum.llm.client");

export type Dict = Record<string, unknown>;
/** A message as a ChatMessage or a raw provider dict. */
export type MessageInput = ChatMessage | Dict;
/** A tool as a ToolDefinition or a raw dict. */
export type ToolInput = ToolDefinition | Dict;

/** Clock used by {@link LLMRateLimiter} (seconds; injectable for tests). */
export interface RateLimiterClock {
  now(): number;
  sleep(seconds: number): Promise<void>;
}

const realClock: RateLimiterClock = {
  now: () => performance.now() / 1000,
  sleep: (s) => new Promise((resolve) => setTimeout(resolve, s * 1000)),
};

/** Simple token-bucket rate limiter for LLM API requests (RPM). One lock for the whole limiter. */
export class LLMRateLimiter {
  readonly rpm: number;
  tokens: number;
  private lastUpdate: number | null = null;
  private lock: Promise<void> = Promise.resolve();
  private readonly clock: RateLimiterClock;

  constructor(rpm: number, clock: RateLimiterClock = realClock) {
    this.rpm = rpm;
    this.tokens = rpm;
    this.clock = clock;
  }

  /** Take one token, waiting (while holding the lock) when the bucket is empty. */
  acquire(): Promise<void> {
    const run = this.lock.then(() => this.take());
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async take(): Promise<void> {
    const now = this.clock.now();
    if (this.lastUpdate === null) {
      this.lastUpdate = now;
      this.tokens -= 1;
      return;
    }
    const elapsed = now - this.lastUpdate;
    this.lastUpdate = now;
    this.tokens = Math.min(this.rpm, this.tokens + elapsed * (this.rpm / 60));
    if (this.tokens < 1) {
      const wait = (1 - this.tokens) * (60 / this.rpm);
      logger.warning("Rate limit reached, waiting %ss", pyFixed(wait, 2));
      await this.clock.sleep(wait);
      this.tokens = 0;
    } else {
      this.tokens -= 1;
    }
  }
}

/** `LLMClient` constructor options. */
export interface LLMClientOptions {
  config?: LLMConfig | null;
  enableLangfuse?: boolean;
  /** Optional priority dispatcher: PriorityDispatcher for external APIs, TwoLevelDispatcher for internal models. */
  dispatcher?: PriorityDispatcher | TwoLevelDispatcher | null;
}

/** Policy-gate options shared by chat() and chatStream(). */
export interface PolicyGateOptions {
  policyStore?: PolicyStore | null;
  policySubject?: string | null;
  dataLabels?: Set<string> | null;
}

/** `chatStream()` options (Python keyword arguments). */
export interface ChatStreamOptions extends PolicyGateOptions {
  config?: LLMConfig | null;
  tools?: ToolInput[] | null;
  toolChoice?: ProviderToolChoice | null;
  traceMetadata?: Dict | null;
}

/** `chat()` options (Python keyword arguments). */
export interface ChatOptions extends ChatStreamOptions {
  sessionId?: string | null;
  autoSession?: boolean;
  priority?: number;
  stagePriority?: number;
}

// Span input as Python's observe captures it: every parameter, defaults applied (snake_case).
export function chatInput(messages: unknown, o: ChatOptions = {}): Dict {
  return {
    messages,
    config: o.config ?? null,
    tools: o.tools ?? null,
    tool_choice: o.toolChoice ?? null,
    session_id: o.sessionId ?? null,
    trace_metadata: o.traceMetadata ?? null,
    auto_session: o.autoSession ?? true,
    priority: o.priority ?? 5,
    stage_priority: o.stagePriority ?? 5,
    policy_store: o.policyStore ?? null,
    policy_subject: o.policySubject ?? null,
    data_labels: o.dataLabels ? [...o.dataLabels] : null,
    kwargs: {},
  };
}

/** {@link chatInput} for `chatStream`: Python's `chat_stream` has no session or priority params. */
export function chatStreamInput(messages: unknown, o: ChatStreamOptions = {}): Dict {
  const { session_id, auto_session, priority, stage_priority, ...rest } = chatInput(messages, o);
  return rest;
}

export const SUPPORTED_MODELS: readonly string[] = [
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4o-turbo",
  "gpt-3.5-turbo",
  "claude-haiku-4.5",
  "claude-sonnet-4.5",
  "claude-opus-4.5",
  "gemini/gemini-2.5-pro",
  "gemini/gemini-2.5-flash",
  "gemini/gemini-2.5-flash-lite",
];

/**
 * Run `call` under the total deadline (seconds): on expiry the request is aborted through its
 * signal and LLMTimeoutError is thrown. A null deadline runs `call` without a signal.
 */
export async function runWithDeadline<T>(
  deadline: number | null,
  config: LLMConfig,
  call: (signal: AbortSignal | null) => Promise<T>,
): Promise<T> {
  if (deadline === null) return call(null);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new LLMTimeoutError(
        `LLM call exceeded total deadline of ${pyFixed(deadline, 0)}s (per-attempt timeout=${pyStr(config.timeout)}s, max_retries=${pyStr(config.maxRetries)}); aborted to avoid an unbounded hang.`,
        { timeout: deadline },
      );
      controller.abort(err);
      reject(err);
    }, deadline * 1000);
  });
  try {
    return await Promise.race([call(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}
