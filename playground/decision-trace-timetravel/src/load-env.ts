// Ported from playground/decision-trace-timetravel/config.py (the module-level env block): load the
// repo-root .env with override, clear stale gateway exports the file does not set (this app's list
// has no SMART_GATEWAY_DEFAULT_MODE, as in Python) and turn the Decision Trace feature ON.
// Used as `node --import ./src/load-env.ts`, before any @shyftlabs/continuum-* import.
import { loadEnv } from "../../_shared/env.ts";

loadEnv(undefined, [
  "SMART_GATEWAY_URL",
  "SMART_GATEWAY_API_KEY",
  "EMBEDDER_API_BASE",
  "EMBEDDER_API_KEY",
]);

process.env.DECISION_TRACE_ENABLED ??= "true";
process.env.DECISION_TRACE_DETAIL ??= "full";
process.env.DECISION_TRACE_STORE ??= "redis";
process.env.DECISION_TRACE_CHECKPOINT ??= "true";
