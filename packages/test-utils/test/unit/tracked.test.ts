import fc from "fast-check";
import { expect, it } from "vitest";
import { trackedMemoryClient, trackedSessionClient } from "../../src/fakes/tracked.js";

const id = fc.option(fc.stringMatching(/^[a-z0-9-]{1,10}$/), { nil: undefined });
const call = fc.record({ userId: id, agentId: id, sessionId: id });

it.each([trackedMemoryClient, trackedSessionClient])(
  "records every id passed and forwards the call",
  (wrap) => {
    fc.assert(
      fc.property(fc.array(call), (calls) => {
        const inner = {
          n: 0,
          async add(_m: string, o: object) {
            this.n++;
            return o;
          },
        };
        const client = wrap(inner);
        for (const c of calls) void client.add("m", c);
        expect(inner.n).toBe(calls.length);
        const want = (k: "userId" | "agentId" | "sessionId") =>
          new Set(calls.map((c) => c[k]).filter((v): v is string => !!v));
        expect(client.created.userIds).toEqual(want("userId"));
        expect(client.created.agentIds).toEqual(want("agentId"));
        expect(client.created.sessionIds).toEqual(want("sessionId"));
      }),
    );
  },
);
