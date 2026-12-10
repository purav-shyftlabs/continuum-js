// SupervisedConfig of continuum/agent/workflow/supervised.py (its own module to keep files short).
import { validateGateSettings } from "../config.js";
import { FailStrategy } from "../types/enums.js";
import type { VerdictMode } from "./quality-gate.js";

/** Constructor fields of {@link SupervisedConfig}. */
export interface SupervisedConfigInit {
  qualityThreshold?: number;
  maxRetries?: number;
  supervisorModel?: string | null;
  supervisorTemperature?: number | null;
  supervisorMaxTokens?: number | null;
  passFullHistory?: boolean;
  failStrategy?: FailStrategy;
  pipelineContextMaxChars?: number | null;
  verdictMode?: VerdictMode;
  systemOneBackend?: string | null;
  systemOnePassThreshold?: number;
}

/** Configuration for SupervisedSequentialAgent. */
export class SupervisedConfig {
  /** Retry if the supervisor score is below this. */
  qualityThreshold: number;
  /** Max retries per step before giving up. */
  maxRetries: number;
  /** Model for quality scoring (default: the pipeline agent's model). */
  supervisorModel: string | null;
  /** Temperature for the supervisor scoring call (null omits it). */
  supervisorTemperature: number | null;
  /** max_tokens for the supervisor call; null = the normal LLM default. */
  supervisorMaxTokens: number | null;
  /** Pass the full history vs just the last output. */
  passFullHistory: boolean;
  failStrategy: FailStrategy;
  /** null = no truncation. */
  pipelineContextMaxChars: number | null;
  /** "system_one_classifier": a System One classifier may approve a step before the supervisor. */
  verdictMode: VerdictMode;
  systemOneBackend: string | null;
  systemOnePassThreshold: number;

  constructor(init: SupervisedConfigInit = {}) {
    const keep = <T>(v: T | undefined, d: T): T => (v === undefined ? d : v);
    this.qualityThreshold = init.qualityThreshold ?? 0.7;
    this.maxRetries = init.maxRetries ?? 2;
    this.supervisorModel = init.supervisorModel ?? null;
    this.supervisorTemperature = keep(init.supervisorTemperature, 0.1);
    this.supervisorMaxTokens = init.supervisorMaxTokens ?? null;
    this.passFullHistory = init.passFullHistory ?? false;
    this.failStrategy = init.failStrategy ?? FailStrategy.FAIL_FAST;
    this.pipelineContextMaxChars = keep(init.pipelineContextMaxChars, 300);
    this.verdictMode = init.verdictMode ?? "llm";
    this.systemOneBackend = init.systemOneBackend ?? null;
    this.systemOnePassThreshold = init.systemOnePassThreshold ?? 0.9;
    validateGateSettings(this.verdictMode, this.systemOnePassThreshold);
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      quality_threshold: this.qualityThreshold,
      max_retries: this.maxRetries,
      supervisor_model: this.supervisorModel,
      supervisor_temperature: this.supervisorTemperature,
      supervisor_max_tokens: this.supervisorMaxTokens,
      pass_full_history: this.passFullHistory,
      fail_strategy: this.failStrategy,
      pipeline_context_max_chars: this.pipelineContextMaxChars,
      verdict_mode: this.verdictMode,
      system_one_backend: this.systemOneBackend,
      system_one_pass_threshold: this.systemOnePassThreshold,
    };
  }
}
