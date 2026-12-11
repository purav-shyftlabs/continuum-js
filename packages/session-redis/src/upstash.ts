// `@shyftlabs/continuum-session-redis/upstash`: the Redis session provider over Upstash's REST API, for edge
// runtimes without TCP (spec 05 §4.7, a TS-only extension). Same keys, JSON and command order as
// the ioredis provider, so Python, Node and edge processes share one session store. Importing this
// entry registers the "upstash" provider.

import { registerProvider, type SessionConfig } from "@shyftlabs/continuum-session";
import { Redis } from "@upstash/redis";
import { RedisLikeSessionProvider } from "./base-provider.js";
import type { RedisLikeProviderOptions } from "./connection.js";
import { fromUpstash, type RedisLike, type UpstashClient } from "./redis-like.js";

/** Options of {@link UpstashRedisSessionProvider}. */
export interface UpstashProviderOptions extends Omit<RedisLikeProviderOptions, "client"> {
  /**
   * The Upstash client, built with `automaticDeserialization: false`. Defaults to one from
   * `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`.
   */
  client?: UpstashClient | null;
}

/** Session provider using Upstash Redis over HTTP. Provider name: "upstash". */
export class UpstashRedisSessionProvider extends RedisLikeSessionProvider {
  constructor(config: SessionConfig, options: UpstashProviderOptions = {}) {
    super(config, {
      ...options,
      client: options.client ? fromUpstash(options.client) : null,
    });
    if (options.autoInitialize ?? true) this.initialize();
  }

  get providerName(): string {
    return "upstash";
  }

  protected _buildClient(): RedisLike {
    // Strings must come back exactly as stored: no JSON auto-deserialization.
    return fromUpstash(Redis.fromEnv({ automaticDeserialization: false }));
  }
}

registerProvider("upstash", UpstashRedisSessionProvider);

export { fromUpstash, type UpstashClient, type UpstashTransaction } from "./redis-like.js";
