// Port of the metric dataclasses in continuum/observability/metrics.py (spec 06 §3.7). Fields keep the
// Python (snake_case) names, as the tracing data classes do.
import { getLogger } from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.observability.metrics");

/** Seconds on a monotonic clock, like Python `time.perf_counter()`. */
export const perfCounter = (): number => performance.now() / 1000;

/** Latency measurement data. */
export class LatencyMetric {
  name: string;
  start_time: number;
  end_time: number | null;
  duration_ms: number | null;
  metadata: Record<string, unknown>;

  constructor(
    name: string,
    start_time: number,
    end_time: number | null = null,
    duration_ms: number | null = null,
    metadata: Record<string, unknown> = {},
  ) {
    this.name = name;
    this.start_time = start_time;
    this.end_time = end_time;
    this.duration_ms = duration_ms;
    this.metadata = metadata;
  }

  /** Stop the timer and return duration in milliseconds. */
  stop(): number {
    this.end_time = perfCounter();
    this.duration_ms = (this.end_time - this.start_time) * 1000;
    return this.duration_ms;
  }
}

// Pricing per token (input, output) in USD. Insertion order matters: the first key contained in the
// model name wins, so "gpt-4o-mini" gets gpt-4o pricing, as in Python.
const PRICING: [string, number, number][] = [
  ["gpt-4o", 0.0000025, 0.00001],
  ["gpt-4o-mini", 0.00000015, 0.0000006],
  ["gpt-4o-turbo", 0.0000025, 0.00001],
  ["gpt-3.5-turbo", 0.0000005, 0.0000015],
  ["gemini-2.5-pro", 0.00000125, 0.000005],
  ["gemini-2.5-flash", 0.0000001, 0.0000004],
  ["gemini-2.5-flash-lite", 0.0000001, 0.0000004],
  ["claude-haiku-4.5", 0.000001, 0.000005],
  ["claude-sonnet-4.5", 0.000003, 0.000015],
  ["claude-opus-4.5", 0.000015, 0.000075],
];

/** Token usage measurement data. */
export class TokenUsageMetric {
  name: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  model: string | null;
  timestamp: Date;

  constructor(
    name: string,
    options: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      model?: string | null;
      timestamp?: Date;
    } = {},
  ) {
    this.name = name;
    this.prompt_tokens = options.prompt_tokens ?? 0;
    this.completion_tokens = options.completion_tokens ?? 0;
    this.total_tokens = options.total_tokens ?? 0;
    this.model = options.model ?? null;
    this.timestamp = options.timestamp ?? new Date();
  }

  /** Estimate cost based on model using hardcoded pricing table. Pricing is per token in USD. */
  get costEstimate(): number | null {
    return estimateTokenCost(this.model, this.prompt_tokens, this.completion_tokens);
  }
}

/**
 * {@link TokenUsageMetric.costEstimate} for the given fields (shared with the collector's compact
 * history, which keeps the fields without the object).
 */
export function estimateTokenCost(
  model: string | null,
  promptTokens: number,
  completionTokens: number,
): number | null {
  if (!model) return null;
  try {
    const modelLower = model.toLowerCase().split("/").at(-1) as string;
    const pricing = PRICING.find(([k]) => modelLower.includes(k));
    if (!pricing) return null;
    const total = promptTokens * pricing[1] + completionTokens * pricing[2];
    return total > 0 ? total : null;
  } catch (e) {
    logger.warning("Could not calculate cost for model %s: %s", model, e);
    return null;
  }
}

/** Error tracking data. */
export class ErrorMetric {
  name: string;
  error_type: string;
  error_message: string;
  timestamp: Date;
  metadata: Record<string, unknown>;

  constructor(
    name: string,
    error_type: string,
    error_message: string,
    metadata: Record<string, unknown> = {},
    timestamp: Date = new Date(),
  ) {
    this.name = name;
    this.error_type = error_type;
    this.error_message = error_message;
    this.metadata = metadata;
    this.timestamp = timestamp;
  }
}
