// Shared fakes for the decorator tests: a recording observation client and a fresh trace scope.
import fc from "fast-check";
import * as tc from "../../src/trace-context.js";

export type Body = Record<string, unknown>;

/** A recording observation client: `span()` returns a child that records `end`/`update`. */
export class FakeClient {
  children: FakeClient[] = [];
  ends: Body[] = [];
  updates: Body[] = [];
  constructor(readonly body: Body = {}) {}
  span(body: Body): FakeClient {
    const child = new FakeClient(body);
    this.children.push(child);
    return child;
  }
  generation(): null {
    return null;
  }
  event(): null {
    return null;
  }
  score(): null {
    return null;
  }
  update(body: Body): void {
    this.updates.push(body);
  }
  end(body: Body = {}): void {
    this.ends.push(body);
  }
}

/** Runs `fn` in a fresh forked context under a trace whose client is a FakeClient. */
export function underTrace<R>(fn: (root: FakeClient, traceId: string) => R): R {
  return tc.forkTraceContext(() => {
    tc.clearTraceContext();
    const root = new FakeClient();
    const traceId = crypto.randomUUID();
    tc.setTraceContext({
      trace_id: traceId,
      trace_client: root as unknown as tc.ObservationClient,
    });
    return fn(root, traceId);
  });
}

export const word: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9]{0,11}$/);
