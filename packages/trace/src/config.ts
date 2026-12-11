// Trace feature configuration (continuum.agent.trace.config): reads the DECISION_TRACE_* settings
// live on every call and builds the configured store once.
import { settings } from "@shyftlabs/continuum-core";
import { InMemoryTraceStore, NullTraceStore, RedisTraceStore, type TraceStore } from "./store.js";
import { parseTraceDetail, type TraceDetail } from "./types.js";

/** DECISION_TRACE_ENABLED. */
export function isTraceEnabled(): boolean {
  return Boolean(settings.decisionTraceEnabled);
}

/** DECISION_TRACE_DETAIL; throws `ValueError` for an unknown value. */
export function traceDetail(): TraceDetail {
  return parseTraceDetail(settings.decisionTraceDetail);
}

/** DECISION_TRACE_CHECKPOINT. */
export function checkpointEnabled(): boolean {
  return Boolean(settings.decisionTraceCheckpoint);
}

let cached: TraceStore | undefined;

function buildStore(): TraceStore {
  const backend = settings.decisionTraceStore;
  if (backend === "memory") return new InMemoryTraceStore();
  if (backend === "null") return new NullTraceStore();
  try {
    return new RedisTraceStore({ ttlSeconds: settings.decisionTraceTtlDays * 24 * 3600 });
  } catch {
    return new NullTraceStore();
  }
}

/**
 * The configured store, built once (Python `lru_cache`); `getTraceStore.cacheClear()` resets it.
 * Persistence must never break a run, so a Redis store that cannot be built falls back to Null.
 */
export const getTraceStore: (() => TraceStore) & { cacheClear(): void } = Object.assign(
  (): TraceStore => {
    cached ??= buildStore();
    return cached;
  },
  {
    cacheClear(): void {
      cached = undefined;
    },
  },
);
