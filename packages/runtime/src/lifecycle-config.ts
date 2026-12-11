// Port of the data half of continuum/core/lifecycle.py: configuration validation, the lifecycle
// state and the initialization result. The orchestration lives in lifecycle.ts.
import { pyIsoformat, settings } from "@shyftlabs/continuum-core";
import type { OverallHealthResult } from "./health-types.js";

/**
 * A configuration validation error (Python's `core.lifecycle.ConfigurationError` dataclass, not the
 * exception of the same name). Exported from `@shyftlabs/continuum-runtime/core` under its Python name and
 * everywhere as `ConfigValidationIssue`.
 */
export class ConfigurationError {
  field: string;
  message: string;
  /** "error" or "warning". */
  severity: string;

  constructor(field: string, message: string, severity = "error") {
    this.field = field;
    this.message = message;
    this.severity = severity;
  }

  /** `__str__`: `[ERROR] FIELD: message`. */
  toString(): string {
    return `[${this.severity.toUpperCase()}] ${this.field}: ${this.message}`;
  }
}

const warning = (field: string, message: string): ConfigurationError =>
  new ConfigurationError(field, message, "warning");

/**
 * Validate all SDK configuration at startup: checks that required configurations are set for the
 * enabled features. Messages name the field, never its value.
 *
 * @returns `[errors, warnings]`
 */
export function validateConfiguration(): [ConfigurationError[], ConfigurationError[]] {
  const errors: ConfigurationError[] = [];
  const warnings: ConfigurationError[] = [];

  if (settings.memoryEnabled) {
    // Checked even when the vector store is milvus (Python parity).
    if (!settings.qdrantHost) {
      errors.push(new ConfigurationError("QDRANT_HOST", "Required when MEMORY_ENABLED=true"));
    }
    if (!settings.memoryLlmModel) {
      warnings.push(
        warning("MEMORY_LLM_MODEL", "Not set, will use default model for memory extraction"),
      );
    }
    if (!settings.embedderModel) {
      warnings.push(warning("EMBEDDER_MODEL", "Not set, will use default embedder"));
    }
  }

  if (settings.sessionEnabled && !settings.sessionRedisHost) {
    errors.push(new ConfigurationError("SESSION_REDIS_HOST", "Required when SESSION_ENABLED=true"));
  }

  if (settings.langfuseEnabled) {
    if (!settings.langfusePublicKey) {
      errors.push(
        new ConfigurationError("LANGFUSE_PUBLIC_KEY", "Required when LANGFUSE_ENABLED=true"),
      );
    }
    if (!settings.langfuseSecretKey) {
      errors.push(
        new ConfigurationError("LANGFUSE_SECRET_KEY", "Required when LANGFUSE_ENABLED=true"),
      );
    }
  }

  const hasLlmKey = [
    settings.openaiApiKey,
    settings.anthropicApiKey,
    settings.geminiApiKey,
    settings.azureApiKey,
  ].some(Boolean);
  if (!hasLlmKey) {
    warnings.push(
      warning("LLM_API_KEY", "No LLM API key configured (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.)"),
    );
  }

  if (!settings.defaultLlmModel) {
    warnings.push(
      warning("DEFAULT_LLM_MODEL", "Not set, will need to specify model in each request"),
    );
  }

  return [errors, warnings];
}

/** Lifecycle state of the SDK. */
export const LifecycleState = {
  NOT_INITIALIZED: "not_initialized",
  INITIALIZING: "initializing",
  RUNNING: "running",
  SHUTTING_DOWN: "shutting_down",
  SHUTDOWN: "shutdown",
  FAILED: "failed",
} as const;
/** Lifecycle state of the SDK. */
export type LifecycleState = (typeof LifecycleState)[keyof typeof LifecycleState];

/** Result of SDK initialization. */
export class InitializationResult {
  success: boolean;
  state: LifecycleState;
  health: OverallHealthResult | null;
  errors: string[];
  warnings: string[];
  initializedAt: Date;

  constructor(init: {
    success: boolean;
    state: LifecycleState;
    health?: OverallHealthResult | null;
    errors?: string[];
    warnings?: string[];
    initializedAt?: Date;
  }) {
    this.success = init.success;
    this.state = init.state;
    this.health = init.health ?? null;
    this.errors = init.errors ?? [];
    this.warnings = init.warnings ?? [];
    this.initializedAt = init.initializedAt ?? new Date();
  }

  /** Convert to a dictionary (snake_case keys, as Python). */
  toDict(): Record<string, unknown> {
    return {
      success: this.success,
      state: this.state,
      health: this.health ? this.health.toDict() : null,
      errors: this.errors,
      warnings: this.warnings,
      initialized_at: pyIsoformat(this.initializedAt.getTime() * 1000),
    };
  }
}
