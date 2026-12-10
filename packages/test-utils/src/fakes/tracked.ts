// TrackedClient / TrackedSession from the memory and session integration tests: wrap a client and
// record every userId / agentId / sessionId it is called with, so teardown can delete them.

export interface TrackedIds {
  userIds: Set<string>;
  agentIds: Set<string>;
  sessionIds: Set<string>;
}
export type Tracked<T> = T & { readonly created: TrackedIds };

const KEYS = [
  ["userId", "userIds"],
  ["agentId", "agentIds"],
  ["sessionId", "sessionIds"],
] as const;

function tracked<T extends object>(inner: T): Tracked<T> {
  const created: TrackedIds = { userIds: new Set(), agentIds: new Set(), sessionIds: new Set() };
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "created") return created;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        for (const arg of args) {
          if (arg === null || typeof arg !== "object") continue;
          for (const [key, set] of KEYS) {
            const id = (arg as Record<string, unknown>)[key];
            if (typeof id === "string" && id) created[set].add(id);
          }
        }
        return value.apply(target, args);
      };
    },
  }) as Tracked<T>;
}

/** Wrap a MemoryClient-like object and record the ids it creates. */
export const trackedMemoryClient: <T extends object>(inner: T) => Tracked<T> = tracked;
/** Wrap a SessionClient-like object and record the ids it creates. */
export const trackedSessionClient: <T extends object>(inner: T) => Tracked<T> = tracked;
