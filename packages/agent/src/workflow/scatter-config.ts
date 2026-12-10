// ScatterConfig of continuum/agent/workflow/scatter.py (split out to keep scatter.ts small).
import { FailStrategy, MergeStrategy } from "../types/enums.js";

/** Constructor fields of {@link ScatterConfig}. */
export interface ScatterConfigInit {
  mergeStrategy?: MergeStrategy;
  failStrategy?: FailStrategy;
  timeout?: number | null;
  splitModel?: string | null;
  summaryModel?: string | null;
  summaryPrompt?: string | null;
  splitTemperature?: number | null;
  summaryTemperature?: number | null;
}

/** Configuration for ScatterAgent. */
export class ScatterConfig {
  mergeStrategy: MergeStrategy;
  failStrategy: FailStrategy;
  /** Overall timeout in seconds; `null` waits without a limit. */
  timeout: number | null;
  /** Model for LLM task splitting. */
  splitModel: string | null;
  /** Model for LLM result merging. */
  summaryModel: string | null;
  /** Custom merge prompt. */
  summaryPrompt: string | null;
  /** Temperature of the LLM split call (`null` omits it). */
  splitTemperature: number | null;
  /** Temperature of the LLM merge call (`null` omits it). */
  summaryTemperature: number | null;

  constructor(init: ScatterConfigInit = {}) {
    this.mergeStrategy = init.mergeStrategy ?? MergeStrategy.LLM_SUMMARIZE;
    this.failStrategy = init.failStrategy ?? FailStrategy.CONTINUE_ON_ERROR;
    this.timeout = init.timeout === undefined ? 300 : init.timeout;
    this.splitModel = init.splitModel ?? null;
    this.summaryModel = init.summaryModel ?? null;
    this.summaryPrompt = init.summaryPrompt ?? null;
    this.splitTemperature = init.splitTemperature === undefined ? 0.2 : init.splitTemperature;
    this.summaryTemperature = init.summaryTemperature === undefined ? 0.3 : init.summaryTemperature;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      merge_strategy: this.mergeStrategy,
      fail_strategy: this.failStrategy,
      timeout: this.timeout,
      split_model: this.splitModel,
      summary_model: this.summaryModel,
      summary_prompt: this.summaryPrompt,
      split_temperature: this.splitTemperature,
      summary_temperature: this.summaryTemperature,
    };
  }
}
