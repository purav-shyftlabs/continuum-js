// The SQL-injection guard of the dataset scripts (build_golden_dataset.py, generate_eval_dataset.py).
// Both Python modules carry the same seven-type allowlist; here they share one implementation.
import { pyRepr } from "@shyftlabs/continuum-core";
import { pyError } from "../py.js";

/** Sampling targets per source type (build-golden-dataset): about 408 cases in total. */
export const SAMPLE_TARGETS: Readonly<Record<string, number>> = Object.freeze({
  irc: 100,
  appellate: 100,
  tax_court: 50,
  fed_claims: 50,
  treasury_reg: 80,
  scotus: 15, // all available
  treaty: 13, // all available
});

/**
 * The only source_type values that may be interpolated into a SQL string. The psql calls run via
 * `docker exec` (no driver-side parameter binding), so source_type is validated against this
 * allowlist first: untrusted input can never reach the query.
 */
export const ALLOWED_SOURCE_TYPES: ReadonlySet<string> = new Set(Object.keys(SAMPLE_TARGETS));

/**
 * Reject any source_type not in {@link ALLOWED_SOURCE_TYPES} (throws Python's `ValueError`).
 *
 * Guards the pgvector queries against SQL injection by construction: the value is interpolated
 * into SQL, so it must be one of the known, hardcoded types.
 */
export function _requireKnownSourceType(sourceType: string): string {
  if (!ALLOWED_SOURCE_TYPES.has(sourceType)) {
    const sorted = [...ALLOWED_SOURCE_TYPES].sort();
    throw pyError(
      "ValueError",
      `Unknown source_type ${pyRepr(sourceType)}; expected one of ${pyRepr(sorted)}`,
    );
  }
  return sourceType;
}
