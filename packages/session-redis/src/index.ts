// `@shyftlabs/continuum-session-redis`: Redis session providers (port of continuum/session/providers/redis.py).
// Importing this entry registers the "redis" provider; `@shyftlabs/continuum-session-redis/upstash` adds
// "upstash" (Upstash REST, for edge runtimes).
import { registerProvider } from "@shyftlabs/continuum-session";
import { RedisSessionProvider } from "./redis.js";

registerProvider("redis", RedisSessionProvider);

export { RedisLikeSessionProvider } from "./base-provider.js";
export { RedisLikeConnection, type RedisLikeProviderOptions } from "./connection.js";
export { RedisSessionProvider } from "./redis.js";
export { fromIoredis, type RedisLike, type RedisTransactionLike } from "./redis-like.js";
export { VERSION } from "./version.js";
