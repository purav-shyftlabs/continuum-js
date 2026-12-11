// TS-only: span inputs of the traced service methods are keyed like Python's. The golden key sets
// and defaults in span-input-keys.json come from the real Python 2.1.0 `_get_function_input`
// (generate_span_input_keys.py). Keyword parameters the TS port takes in one options object are
// read from it by their camelCase key; absent ones fall back to Python's default.
import { HandoffExecutor, MemoryService, SessionService } from "@shyftlabs/continuum-agent";
import { Mem0Provider } from "@shyftlabs/continuum-memory-mem0";
import { forkTraceContext, setTraceContext } from "@shyftlabs/continuum-observability";
import { SessionClient } from "@shyftlabs/continuum-session";
import { RedisLikeSessionProvider } from "@shyftlabs/continuum-session-redis";
import { ToolExecutor } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import golden from "./span-input-keys.json" with { type: "json" };

type Dict = Record<string, unknown>;
type Golden = Record<string, { keys: string[]; defaults: Dict }>;
const GOLDEN = golden as Golden;

type Method = (...args: unknown[]) => unknown;
/** A traced method called on a bare receiver: the span opens before the body runs (and fails). */
const onProto =
  (cls: { prototype: object }, method: string) =>
  (args: unknown[]): unknown =>
    ((cls.prototype as Record<string, Method>)[method] as Method).apply(
      Object.create(cls.prototype),
      args,
    );

/** span -> how to call it and how many leading TS positional parameters it has. */
const SITES: Record<string, { call: (args: unknown[]) => unknown; positional: number }> = {
  execute_handoff: { call: onProto(HandoffExecutor, "executeHandoff"), positional: 6 },
  save_messages: { call: onProto(SessionService, "saveMessages"), positional: 4 },
  retrieve_memories: { call: onProto(MemoryService, "retrieveMemories"), positional: 3 },
  store_memories: { call: onProto(MemoryService, "storeMemories"), positional: 3 },
  memory_add: { call: onProto(Mem0Provider, "add"), positional: 1 },
  memory_search: { call: onProto(Mem0Provider, "search"), positional: 1 },
  session_get_or_create: { call: onProto(SessionClient, "getOrCreateSession"), positional: 3 },
  session_add_message: { call: onProto(SessionClient, "addMessage"), positional: 2 },
  session_get_history: { call: onProto(SessionClient, "getConversationHistory"), positional: 2 },
  session_get_memories: { call: onProto(SessionClient, "getRelevantMemories"), positional: 2 },
  session_clear: { call: onProto(SessionClient, "clearSession"), positional: 1 },
  session_delete: { call: onProto(SessionClient, "deleteSession"), positional: 1 },
  session_get_metadata: { call: onProto(SessionClient, "getSessionMetadata"), positional: 1 },
  session_update_metadata: {
    call: onProto(SessionClient, "updateSessionMetadata"),
    positional: 2,
  },
  session_provider_get_or_create: {
    call: onProto(RedisLikeSessionProvider, "getOrCreateSession"),
    positional: 3,
  },
  session_provider_add_message: {
    call: onProto(RedisLikeSessionProvider, "addMessage"),
    positional: 2,
  },
  session_provider_get_messages: {
    call: onProto(RedisLikeSessionProvider, "getMessages"),
    positional: 2,
  },
  session_provider_get_metadata: {
    call: onProto(RedisLikeSessionProvider, "getSessionMetadata"),
    positional: 1,
  },
  session_provider_update_metadata: {
    call: onProto(RedisLikeSessionProvider, "updateSessionMetadata"),
    positional: 2,
  },
  session_provider_clear: {
    call: onProto(RedisLikeSessionProvider, "clearSession"),
    positional: 1,
  },
  session_provider_delete: {
    call: onProto(RedisLikeSessionProvider, "deleteSession"),
    positional: 1,
  },
  execute_tool_calls: {
    call: (args) => (new ToolExecutor().executeToolCalls as Method)(...args),
    positional: 1,
  },
};

const camel = (name: string): string =>
  name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

/** The span bodies a call opens, recorded by a stand-in trace client. */
async function spansOf(call: () => unknown): Promise<Dict[]> {
  const bodies: Dict[] = [];
  const client = {
    span: (b: Dict) => {
      bodies.push(b);
      return client;
    },
    generation: () => client,
    event: () => undefined,
    score: () => undefined,
    update: () => undefined,
    end: () => undefined,
  };
  await forkTraceContext(async () => {
    setTraceContext({ trace_id: "t", trace_client: client });
    try {
      await call();
    } catch {
      // the bare receiver makes the body fail; the span input is already captured
    }
  });
  return bodies;
}

const value = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);

describe("span inputs keyed like Python 2.1.0", () => {
  it("covers every golden span", () => {
    expect(Object.keys(SITES).sort()).toEqual(Object.keys(GOLDEN).sort());
  });

  for (const [span, site] of Object.entries(SITES)) {
    it(`${span}: Python keys, positional values, options by camelCase key, else the default`, async () => {
      const { keys, defaults } = GOLDEN[span] as Golden[string];
      const kw = keys.slice(site.positional);
      await fc.assert(
        fc.asyncProperty(
          fc.array(value, { minLength: site.positional, maxLength: site.positional }),
          fc.subarray(kw),
          value,
          async (positional, given, v) => {
            const options = Object.fromEntries(given.map((k) => [camel(k), `${v}-${k}`]));
            const args = kw.length > 0 ? [...positional, options] : positional;
            const bodies = await spansOf(() => site.call(args));
            const input = bodies.find((b) => b.name === span)?.input as Dict;
            expect(Object.keys(input)).toEqual(keys);
            keys.forEach((k, i) => {
              if (i < site.positional) expect(input[k]).toBe(positional[i]);
              else if (given.includes(k)) expect(input[k]).toBe(`${v}-${k}`);
              else expect(input[k]).toEqual(k in defaults ? defaults[k] : null);
            });
          },
        ),
        { numRuns: 20 },
      );
    });
  }
});
