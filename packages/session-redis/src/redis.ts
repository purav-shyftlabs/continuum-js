// RedisSessionProvider: the Redis session provider over ioredis (Node). The client is built by
// @shyftlabs/continuum-connectors' RedisConnector, the single place Redis connections are constructed.
import { ensureIoredisLoaded, RedisConnector } from "@shyftlabs/continuum-connectors/redis";
import type { SessionConfig } from "@shyftlabs/continuum-session";
import { RedisLikeSessionProvider } from "./base-provider.js";
import type { RedisLikeProviderOptions } from "./connection.js";
import { fromIoredis, type RedisLike } from "./redis-like.js";

// ioredis is an optional peer loaded with a dynamic import; until it settles a synchronous
// initialize() defers (aping() awaits it and retries) instead of failing for good.
let ioredisSettled = false;
void ensureIoredisLoaded().then(() => {
  ioredisSettled = true;
});

/**
 * Session provider using Redis (ioredis): a JSON STRING per session for metadata, a LIST of JSON
 * messages, TTLs on both, and a sliding window for the message limit.
 *
 * @example
 * const provider = new RedisSessionProvider(new SessionConfig());
 * const sessionId = await provider.getOrCreateSession(null, "user-123");
 * await provider.addMessage(sessionId, { role: "user", content: "Hello" });
 */
export class RedisSessionProvider extends RedisLikeSessionProvider {
  /** The connector that builds the ioredis client. */
  readonly _connector: RedisConnector;

  constructor(config: SessionConfig, options: RedisLikeProviderOptions = {}) {
    super(config, options);
    this._connector = new RedisConnector(config);
    if (options.autoInitialize ?? true) this.initialize();
  }

  get providerName(): string {
    return "redis";
  }

  protected _buildClient(): RedisLike {
    const client = this._connector.buildClient();
    // Failures surface through the commands; keep ioredis from printing "Unhandled error event".
    client.on("error", () => {});
    return fromIoredis(client);
  }

  protected override _clientReady(): boolean {
    return ioredisSettled;
  }

  protected override async _prepare(): Promise<void> {
    await ensureIoredisLoaded();
  }
}
