// Port of continuum/temporal/config.py. Field names stay snake_case, as in Python.
import { getSettings } from "@shyftlabs/continuum-core";

export interface TemporalConfigFields {
  enabled: boolean;
  host: string;
  namespace: string;
  tls: boolean;
  api_key: string | null;
  task_queue: string;
  enable_human_in_loop: boolean;
  approval_timeout_seconds: number;
  workflow_execution_timeout: number;
  activity_start_to_close_timeout: number;
  activity_retry_max_attempts: number;
}

/** Configuration for the Temporal integration; defaults can be read from the global settings. */
export class TemporalConfig implements TemporalConfigFields {
  enabled = false;
  host = "localhost:7233";
  namespace = "default";
  tls = false;
  api_key: string | null = null;
  task_queue = "orchestrator-agents";
  enable_human_in_loop = true;
  approval_timeout_seconds = 86400;
  workflow_execution_timeout: number = 86400 * 7;
  activity_start_to_close_timeout = 300;
  activity_retry_max_attempts = 3;

  constructor(fields: Partial<TemporalConfigFields> = {}) {
    // An explicit `undefined` keeps the default, as an omitted dataclass argument does.
    for (const [k, v] of Object.entries(fields))
      if (v !== undefined) Object.assign(this, { [k]: v });
  }

  /** Create config from global settings (read per call, so test overrides apply). */
  static fromSettings(): TemporalConfig {
    const s = getSettings();
    return new TemporalConfig({
      enabled: s.temporalEnabled,
      host: s.temporalHost,
      namespace: s.temporalNamespace,
      tls: s.temporalTls,
      api_key: s.temporalApiKey,
      task_queue: s.temporalTaskQueue,
      enable_human_in_loop: s.temporalEnableHumanInLoop,
      approval_timeout_seconds: s.temporalApprovalTimeoutSeconds,
      workflow_execution_timeout: s.temporalWorkflowExecutionTimeout,
      activity_start_to_close_timeout: s.temporalActivityStartToCloseTimeout,
      activity_retry_max_attempts: s.temporalActivityRetryMaxAttempts,
    });
  }
}
