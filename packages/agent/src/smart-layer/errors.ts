// Smart-layer classification errors (continuum.agent.smart_layer.errors).

/** Classifier unreachable, misconfigured, or returned unusable tier output (Python `RuntimeError`). */
export class TierClassifierError extends Error {
  static {
    TierClassifierError.prototype.name = "TierClassifierError";
  }
}
