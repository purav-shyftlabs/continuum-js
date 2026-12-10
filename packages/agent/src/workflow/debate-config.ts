// DebateConfig (continuum/agent/workflow/debate.py), split from debate.ts to keep it under 500 lines.
import { orDefault } from "../utils/py-compat.js";

/** Constructor fields of {@link DebateConfig}. */
export interface DebateConfigInit {
  summariseArguments?: boolean;
  summariseModel?: string | null;
  summariseTemperature?: number | null;
  truncateChars?: number | null;
}

/** Configuration for DebateAgent. */
export class DebateConfig {
  /**
   * When true, each side compresses its own argument into 3-5 bullet points before the judge sees
   * it (two extra LLM calls, run concurrently).
   */
  summariseArguments: boolean;
  /** Model for the self-summarisation calls (defaults to the debate agent's model). */
  summariseModel: string | null;
  /** Temperature for the self-summarisation calls (null omits it). */
  summariseTemperature: number | null;
  /** Hard character limit applied after summarisation (or instead of it); null disables it. */
  truncateChars: number | null;

  constructor(init: DebateConfigInit = {}) {
    this.summariseArguments = init.summariseArguments ?? false;
    this.summariseModel = init.summariseModel ?? null;
    this.summariseTemperature = orDefault(init.summariseTemperature, 0.1);
    this.truncateChars = orDefault(init.truncateChars, 2000);
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      summarise_arguments: this.summariseArguments,
      summarise_model: this.summariseModel,
      summarise_temperature: this.summariseTemperature,
      truncate_chars: this.truncateChars,
    };
  }
}
