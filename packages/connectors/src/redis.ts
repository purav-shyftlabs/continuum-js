// Port of continuum/connectors/redis.py: owns the live Redis client build.
//
// A "we own the client" connector: connect() returns the ioredis client, so this is the single place
// Redis connections are constructed; the Redis session provider sources its client here.
// redis-py's BlockingConnectionPool maps to one ioredis client (ioredis multiplexes one socket), so
// `redis_max_connections` and the pool-slot wait timeout have no equivalent and are ignored.
import type * as Fs from "node:fs";
import type { ConnectionOptions } from "node:tls";
import {
  canRequireSync,
  enforceCredential,
  getLogger,
  maskValue,
  nodeBuiltin,
  pyStr,
  requireSync,
} from "@shyftlabs/continuum-core";
import { SessionConfig } from "@shyftlabs/continuum-session";
import type { Redis, RedisOptions } from "ioredis";
import { BaseConnector, ConnectionMode, type ConnectorDescription } from "./base.js";

const logger = getLogger("continuum.connectors.redis");

/** The connection fields the connector reads; `SessionConfig` satisfies it. */
export interface RedisConnectionSettings {
  enabled: boolean;
  redis_host: string;
  redis_port: number;
  redis_password: string | null;
  redis_db: number;
  redis_ssl: boolean;
  /** `"none"` disables certificate verification; null keeps the verifying default. */
  redis_ssl_cert_reqs: string | null;
  /** CA bundle path; null uses the system CAs. */
  redis_ssl_ca_certs: string | null;
}

type RedisCtor = new (options: RedisOptions) => Redis;

// undefined: import not finished; null: ioredis is not installed.
let redisCtor: RedisCtor | null | undefined;
let loading: Promise<boolean> | undefined;

/**
 * Load `ioredis` synchronously now if this runtime can (see `requireSync`); true when that settled
 * `redisCtor` to the class. A failed synchronous load settles nothing: in a bundled app, or a deploy
 * that ships only the files an import names, the dynamic import below still finds it.
 */
function loadIoredisSync(): boolean {
  if (redisCtor !== undefined) return true;
  const m = requireSync<{ Redis: RedisCtor }>("ioredis", import.meta.url);
  if (!m?.Redis) return false;
  redisCtor = m.Redis;
  return true;
}

/** Load the optional `ioredis` peer once; resolves to whether it is available. */
export function ensureIoredisLoaded(): Promise<boolean> {
  if (loadIoredisSync()) return Promise.resolve(redisCtor !== null);
  // Next.js sets NEXT_RUNTIME at build time: its edge build drops this Node-only import.
  loading ??= (
    process.env.NEXT_RUNTIME === "edge"
      ? Promise.reject(new Error("ioredis needs Node.js"))
      : import("ioredis")
  ).then(
    (m) => {
      redisCtor = m.Redis;
      return true;
    },
    () => {
      redisCtor = null;
      return false;
    },
  );
  return loading;
}

/** Whether `ioredis` can be used synchronously now (loaded, or loaded now on demand). */
export function ioredisReady(): boolean {
  return loadIoredisSync();
}

// TS-only: where `ioredis` loads synchronously (Node, Bun, Deno) it is loaded when a client is first
// built, so a process that never opens Redis does not pay for it. Elsewhere the import starts on
// load, so the synchronous buildClient() works once it settles.
if (!canRequireSync(import.meta.url)) void ensureIoredisLoaded();

const runtimeError = (message: string): Error =>
  Object.assign(new Error(message), { name: "RuntimeError" });

/** The ioredis options for a connection config (no socket is opened: `lazyConnect`). */
export function buildRedisOptions(config: RedisConnectionSettings): RedisOptions {
  const options: RedisOptions = {
    host: config.redis_host,
    port: config.redis_port,
    password: config.redis_password ?? undefined,
    db: config.redis_db,
    connectTimeout: 5000,
    commandTimeout: 5000,
    lazyConnect: true,
  };
  if (config.redis_ssl) {
    const tls: ConnectionOptions = {};
    // Only an explicit "none" turns verification off: Python's "optional" still verifies a client
    // connection (ssl.CERT_OPTIONAL means CERT_REQUIRED in client mode).
    if (config.redis_ssl_cert_reqs === "none") tls.rejectUnauthorized = false;
    if (config.redis_ssl_ca_certs != null)
      tls.ca = nodeBuiltin<typeof Fs>("node:fs").readFileSync(config.redis_ssl_ca_certs);
    options.tls = tls;
  }
  return options;
}

/** Connector that builds and probes the Redis client used for sessions. */
export class RedisConnector extends BaseConnector<Redis> {
  override readonly name: string = "redis";

  /** Hosts treated as a local `continuum up` / Docker deployment. */
  static readonly LOCAL_HOSTS: ReadonlySet<string> = new Set([
    "localhost",
    "127.0.0.1",
    "::1",
    "redis",
    "redis-sdk",
  ]);

  private readonly config: RedisConnectionSettings;
  private client: Redis | null = null;

  constructor(config?: RedisConnectionSettings | null) {
    super();
    this.config = config ?? new SessionConfig();
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  isConfigured(): boolean {
    return Boolean(this.config.redis_host);
  }

  get mode(): ConnectionMode {
    if (!this.config.enabled) return ConnectionMode.DISABLED;
    if (RedisConnector.LOCAL_HOSTS.has(this.config.redis_host)) return ConnectionMode.LOCAL_DOCKER;
    // TLS implies a managed/cloud endpoint.
    if (this.config.redis_ssl) return ConnectionMode.CLOUD;
    return ConnectionMode.CUSTOM;
  }

  /** The ioredis client (it stands in for redis-py's pool); null until buildClient is called. */
  get pool(): Redis | null {
    return this.client;
  }

  /**
   * Construct (once) and return the ioredis client. Opens no socket (`lazyConnect`). Needs the
   * `ioredis` import to have settled; `connect()` awaits it.
   * @throws RuntimeError when Redis is not configured or ioredis is unavailable.
   * @throws InsecureConfigurationError on a missing/weak password (unless CONTINUUM_ALLOW_INSECURE).
   */
  buildClient(): Redis {
    if (this.client !== null) return this.client;
    if (!this.isConfigured()) {
      throw runtimeError("Redis is not configured. Set SESSION_REDIS_HOST / SESSION_REDIS_PORT.");
    }
    // Fail-closed on a missing/weak session secret (F8/D2).
    enforceCredential({
      service: "Session Redis",
      credential: this.config.redis_password,
      envVar: "SESSION_REDIS_PASSWORD",
    });
    loadIoredisSync();
    if (!redisCtor) {
      throw runtimeError(
        "ioredis is not available: install the optional peer 'ioredis', or await connect().",
      );
    }
    this.client = new redisCtor(buildRedisOptions(this.config));
    return this.client;
  }

  async connect(): Promise<Redis> {
    await ensureIoredisLoaded();
    return this.buildClient();
  }

  /** PING the server: false on any failure, never throws. */
  override async aping(): Promise<boolean> {
    try {
      const client = await this.connect();
      return Boolean(await client.ping());
    } catch (e) {
      logger.debug("Redis connector aping failed: %s", pyStr(e));
      return false;
    }
  }

  /** Close the client and drop the reference. */
  async aclose(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client === null) return;
    try {
      // quit() on a never-connected lazy client would dial first; just drop it.
      if (client.status === "ready") await client.quit();
      else client.disconnect();
    } catch (e) {
      logger.debug("Error closing Redis connector: %s", pyStr(e));
      client.disconnect();
    }
  }

  override describe(): ConnectorDescription {
    const pwd = this.config.redis_password;
    return {
      ...super.describe(),
      host: this.config.redis_host,
      port: this.config.redis_port,
      db: this.config.redis_db,
      ssl: this.config.redis_ssl,
      password: pwd ? maskValue(pwd) : null,
    };
  }
}
