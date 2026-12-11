// trace conformance (spec 08 section 4.3.2): fixtures/trace against @shyftlabs/continuum-trace (02-WP1).
import { PyDateTime, pyJsonDumps } from "@shyftlabs/continuum-core";
import {
  applyOverride,
  DecisionTrace,
  diffTraces,
  parseStepKind,
  type RedisLike,
  RedisTraceStore,
  TraceRecorder,
} from "../../../packages/trace/src/index.js"; // from src: the package exports point at dist
import { defineArea } from "./cases.js";

/** Python errors keep their class name in `name`; the runner compares it as `pyName`. */
function py<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(e as Error, { pyName: (e as Error).name });
  }
}

const dumps = (t: DecisionTrace): string => pyJsonDumps(t.toDict());
const toCamel = (k: string): string => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const camel = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [toCamel(k), v]));

interface Op {
  op: string;
  args: unknown[];
  kwargs: Record<string, unknown>;
  branch?: Op[];
}

// Python keyword-only arguments become the trailing options object.
function call(rec: TraceRecorder, { op, args, kwargs }: Op): string {
  const a = op === "record" ? [parseStepKind(args[0]), ...args.slice(1)] : args;
  const method = (rec as unknown as Record<string, (...x: unknown[]) => string>)[toCamel(op)];
  return (method as (...x: unknown[]) => string).call(rec, ...a, camel(kwargs));
}

defineArea("trace", {
  "decision-trace-v2": (i) => dumps(DecisionTrace.fromDict(i)),
  redacted: (i) => dumps(DecisionTrace.fromDict(i.trace).redactedCopy(i.policy_name)),
  override: (i) => applyOverride(i.messages, i.override),
  diff: (i) => diffTraces(DecisionTrace.fromDict(i.a), DecisionTrace.fromDict(i.b)),
  keys: (i) => {
    const client = {} as RedisLike; // never called: the key and TTL are derived
    const store = new RedisTraceStore(
      i.prefix === null ? { client } : { client, prefix: i.prefix },
    );
    return { key: store.key(i.run_id), ttl_seconds: store.ttlSeconds };
  },
  isoformat: (i) => py(() => PyDateTime.fromisoformat(i.value).isoformat()),
  "from-dict-errors": (i) => py(() => dumps(DecisionTrace.fromDict(i))),
  recorder: (i) => {
    const opts = { checkpoint: i.checkpoint };
    const rec = new TraceRecorder(i.run_id, i.root_agent, i.user_query, opts);
    const ids: string[] = [];
    for (const op of i.ops as Op[]) {
      if (op.op !== "absorb") ids.push(call(rec, op));
      else {
        const branch = new TraceRecorder(`${i.run_id}:b`, i.root_agent, "", opts);
        for (const b of op.branch ?? []) call(branch, b);
        rec.absorb(branch.trace.steps, camel(op.kwargs) as never);
      }
    }
    const d = rec.buildTrace(camel(i.build)).toDict();
    d.created_at = null;
    for (const s of d.steps as Record<string, unknown>[]) s.started_at = null;
    return { ids, last_step_id: rec.lastStepId(), trace: d };
  },
});
