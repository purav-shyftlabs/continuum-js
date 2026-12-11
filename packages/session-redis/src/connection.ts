// Connection lifecycle of the Redis-backed session providers (continuum/session/providers/redis.py:
// initialize, aping, _ensure_enabled, close).
import {
  getLogger,
  InsecureConfigurationError,
  logOpts,
  settings,
} from "@shyftlabs/continuum-core";
import {
  BaseSessionProvider,
  type SessionConfig,
  SessionNotEnabledError,
} from "@shyftlabs/continuum-session";
import { errorMessage } from "./parse.js";
import type { RedisLike } from "./redis-like.js";

const logger = getLogger("continuum.session.providers.redis");

/** Options shared by the Redis-backed providers. */
export interface RedisLikeProviderOptions {
  /** Initialize immediately (default true). */
  autoInitialize?: boolean;
  /** Use this client instead of building one (tests, a shared client). */
  client?: RedisLike | null;
}

/**
 * The connection half of the Redis-backed session providers: client construction (deferred while
 * the client library loads), the connectivity probe, the enabled guard and close().
 */
export abstract class RedisLikeConnection extends BaseSessionProvider {
  /** The live client (adapter), or null before initialization. Internal. */
  _redis: RedisLike | null = null;
  _initialized = false;
  protected readonly _config: SessionConfig;
  protected readonly _injected: RedisLike | null;
  /** Reason the most recent aping() failed (null on success). */
  protected _lastProbeError: string | null = null;

  constructor(config: SessionConfig, options: RedisLikeProviderOptions = {}) {
    super();
    this._config = config;
    this._injected = options.client ?? null;
  }

  /** Build the client; may throw (InsecureConfigurationError propagates). */
  protected abstract _buildClient(): RedisLike;

  /** False while the client library is still loading: initialize() then defers instead of failing. */
  protected _clientReady(): boolean {
    return true;
  }

  /** Awaited by aping() before a deferred initialize(). */
  protected async _prepare(): Promise<void> {}

  get config(): SessionConfig {
    return this._config;
  }

  get isInitialized(): boolean {
    return this._config.enabled && this._initialized && this._redis !== null;
  }

  /**
   * Reason the most recent aping() failed, or null if it succeeded. Lets the SessionClient report
   * the actual cause (auth error, TLS handshake, bad config) instead of "Redis is unreachable".
   */
  get lastProbeError(): string | null {
    return this._lastProbeError;
  }

  /** Initialize the connection once. True on success, false when disabled or failed. */
  initialize(): boolean {
    if (this._initialized) return this._redis !== null;
    if (!this._config.enabled) {
      logger.info("Sessions are disabled. Set SESSION_ENABLED=true to enable.");
      this._initialized = true;
      return false;
    }
    if (!this._config.is_configured()) {
      logger.warning(
        "Session not properly configured. Check required settings: SESSION_REDIS_HOST, SESSION_REDIS_PORT",
      );
      this._initialized = true;
      return false;
    }
    if (this._injected === null && !this._clientReady()) return false; // retried by aping()
    try {
      this._redis = this._injected ?? this._buildClient();
      this._initialized = true;
      logger.info(
        "Redis Session Provider initialized successfully",
        logOpts({
          extra: {
            redis_host: this._config.redis_host,
            redis_port: this._config.redis_port,
            ttl_seconds: this._config.ttl_seconds,
            max_messages: this._config.max_messages,
            max_connections: this._config.redis_max_connections,
          },
        }),
      );
      return true;
    } catch (e) {
      // A weak/blank secret is an operator misconfiguration, not an outage: fail closed.
      if (e instanceof InsecureConfigurationError) throw e;
      logger.error("Failed to initialize Redis Session Provider: %s", errorMessage(e));
      this._initialized = true;
      return false;
    }
  }

  /** Best-effort connectivity probe: false on any failure, never throws (except fail-closed config). */
  async aping(): Promise<boolean> {
    try {
      if (!this._initialized) {
        await this._prepare();
        this.initialize();
      }
      if (this._redis === null) {
        this._lastProbeError = "Redis client not initialized (sessions disabled or misconfigured)";
        return false;
      }
      await this._redis.ping();
      this._lastProbeError = null; // success clears any prior reason
      return true;
    } catch (e) {
      if (e instanceof InsecureConfigurationError) throw e;
      this._lastProbeError = `${e instanceof Error ? e.name : typeof e}: ${errorMessage(e)}`;
      logger.debug("Redis session probe failed: %s", this._lastProbeError);
      return false;
    }
  }

  protected _ensureEnabled(): RedisLike {
    if (!this.isInitialized || this._redis === null) {
      throw new SessionNotEnabledError(
        "Session operations require sessions to be enabled. Set SESSION_ENABLED=true in your environment.",
      );
    }
    return this._redis;
  }

  /** Close the connection, unless Redis is a shared service (`SHARED_SERVICES_ENABLED`, default on). */
  async close(): Promise<void> {
    if (!this._initialized || this._redis === null) return;
    if (settings.sharedServicesEnabled) {
      logger.debug("Redis is a shared service, skipping connection close");
      return;
    }
    try {
      await this._redis.close();
      logger.debug("Redis client closed");
      this._redis = null;
      this._initialized = false;
      logger.info("Redis Session Provider closed");
    } catch (e) {
      logger.warning("Error closing Redis Session Provider: %s", errorMessage(e));
      this._initialized = false;
    }
  }
}
