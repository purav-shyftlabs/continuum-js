// Port of continuum/observability/data_redaction.py: label-aware telemetry redaction (spec 06 §3.4).
//
// Applied to trace input/output before it reaches the observability backend. Two protections:
// 1. Label-driven: if a policy (explicit or the ambient run policy) denies the run's data labels for
//    the `telemetry` resource, the payload is replaced with a placeholder.
// 2. Secret masking: `redactDict` masks API keys / tokens / passwords regardless of labels.
import {
  compareCodePoints,
  isPlainObject,
  type PolicyStore,
  redactDict,
  resolveActivePolicy,
} from "@shyftlabs/continuum-core";

/** Options for {@link redactForTelemetry} (Python keyword-only arguments). */
export interface RedactForTelemetryOptions {
  policyStore?: PolicyStore | null;
  subject?: string | null;
  labels?: Set<string> | null;
  /**
   * Mask secrets in a plain-object payload (default true). Must be false for arbitrary span
   * payloads: `redactDict` matches keys by substring and would mask `prompt_tokens`. The label
   * gate applies either way.
   */
  maskSecrets?: boolean;
}

/** Return a telemetry-safe version of `data`. A policy check that throws propagates. */
export function redactForTelemetry(
  data: unknown,
  options: RedactForTelemetryOptions = {},
): unknown {
  const [store, subject, labels] = resolveActivePolicy(
    options.policyStore,
    options.subject,
    options.labels,
  );
  if (store !== null && subject !== null) {
    // Python: [subject, *sorted(labels)] if labels else subject (sorted by code point).
    const subjects =
      labels !== null && labels.size > 0
        ? [subject, ...[...labels].sort(compareCodePoints)]
        : subject;
    const decision = store.check(subjects, "telemetry");
    if (!decision.allowed) {
      let placeholder = "restricted by data-label policy";
      if (decision.policyName) placeholder += ` '${decision.policyName}'`;
      return { _redacted: placeholder };
    }
  }
  if ((options.maskSecrets ?? true) && isPlainObject(data)) return redactDict(data);
  return data;
}
