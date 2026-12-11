// Port of continuum/session/config.py: session settings and their validation.
// Field names stay snake_case so env and admin config map one to one with Python. Defaults are read
// from `settings` at construction time, as pydantic's default_factory does.
import {
  enforceCredential,
  MIN_OFFLINE_SECRET_LENGTH,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { z } from "zod";
import { SessionConfigurationError } from "./exceptions.js";

// Safe pool floor: a lower configured value is raised to it.
const MIN_REDIS_CONNECTIONS = 10;

const optionalStr = z.string().nullable();
const int = z.number().int();

// Built per construction so every default reads the current settings.
const schema = (): z.ZodType<SessionConfigFields, z.ZodTypeDef, SessionConfigInit> =>
  z.object({
    provider: z.string().default("redis"),
    enabled: z.boolean().default(settings.sessionEnabled),
    redis_host: z.string().default(settings.sessionRedisHost),
    redis_port: int.default(settings.sessionRedisPort),
    redis_password: optionalStr.default(settings.sessionRedisPassword),
    redis_db: int.default(settings.sessionRedisDb),
    redis_ssl: z.boolean().default(settings.sessionRedisSsl),
    redis_ssl_cert_reqs: optionalStr.default(settings.sessionRedisSslCertReqs),
    redis_ssl_ca_certs: optionalStr.default(settings.sessionRedisSslCaCerts),
    redis_max_connections: int
      .default(settings.sessionRedisMaxConnections)
      .transform((v) => Math.max(v, MIN_REDIS_CONNECTIONS)),
    ttl_seconds: int.default(settings.sessionTtlSeconds),
    max_messages: int.default(settings.sessionMaxMessages),
    key_prefix: z.string().default(settings.sessionKeyPrefix),
    message_limit_strategy: z.enum(["error", "sliding_window"]).default("sliding_window"),
    sliding_window_trim_count: int.default(100),
    fallback_mode: z.enum(["degrade", "fail"]).default(settings.sessionFallbackMode),
    memory_write_mode: z.enum(["sync", "background"]).default(settings.sessionMemoryWriteMode),
    strict_sessions: z.boolean().default(false),
    session_ownership: z.enum(["open", "audit", "enforce"]).default(settings.sessionOwnership),
    require_principal: z.boolean().default(settings.sessionRequirePrincipal),
    hash_session_ids: z.boolean().default(settings.sessionHashIds),
    session_id_secret: optionalStr.default(settings.sessionIdSecret),
  });

/** The fields of {@link SessionConfig} (Python names and types). */
export interface SessionConfigFields {
  provider: string;
  enabled: boolean;
  redis_host: string;
  redis_port: number;
  redis_password: string | null;
  redis_db: number;
  redis_ssl: boolean;
  /** `'none'` disables TLS verification; null keeps the verifying default. */
  redis_ssl_cert_reqs: string | null;
  /** CA bundle path; null uses the system CAs. */
  redis_ssl_ca_certs: string | null;
  /** Floored at 10. */
  redis_max_connections: number;
  ttl_seconds: number;
  max_messages: number;
  key_prefix: string;
  message_limit_strategy: "error" | "sliding_window";
  sliding_window_trim_count: number;
  fallback_mode: "degrade" | "fail";
  memory_write_mode: "sync" | "background";
  strict_sessions: boolean;
  session_ownership: "open" | "audit" | "enforce";
  require_principal: boolean;
  hash_session_ids: boolean;
  session_id_secret: string | null;
}

/** Constructor fields of {@link SessionConfig}; anything omitted comes from settings. */
export type SessionConfigInit = Partial<SessionConfigFields>;

const HASH_WITHOUT_SECRET =
  "hash_session_ids=True requires session_id_secret (SESSION_ID_SECRET). " +
  "A plain hash of a guessable input is still guessable, so the secret " +
  "is what makes the id unguessable — without it, hashing would only " +
  "change how keys look. Set the same value in every process and keep " +
  "it stable across restarts; changing it re-derives every session id.";

/**
 * Configuration for session management. Mutable, like the pydantic model.
 * @throws SessionConfigurationError when hashing is on and the secret is missing or blank.
 * @throws InsecureConfigurationError when hashing is on and the secret is weak (unless
 *   CONTINUUM_ALLOW_INSECURE is set).
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the constructor assigns every interface field
export class SessionConfig {
  constructor(init: SessionConfigInit = {}) {
    Object.assign(this, schema().parse(init));
    this.#validateSessionIdSecret();
  }

  // Fails closed: a control reporting "enabled" while doing nothing is the failure to avoid.
  #validateSessionIdSecret(): void {
    if (!this.hash_session_ids) return; // an unused value cannot be a vulnerability
    // Checked before the guard: CONTINUUM_ALLOW_INSECURE never rescues an absent secret.
    if (!pyStrip(this.session_id_secret ?? "")) {
      throw new SessionConfigurationError(HASH_WITHOUT_SECRET);
    }
    // Guessable offline (every user holds a matched user id -> session id pair), hence the floor.
    enforceCredential({
      service: "Session id hashing",
      credential: this.session_id_secret,
      envVar: "SESSION_ID_SECRET",
      minLength: MIN_OFFLINE_SECRET_LENGTH,
    });
  }

  /** The secret in force, or null when ids are derived in plaintext. */
  get active_session_id_secret(): string | null {
    if (!this.hash_session_ids) return null;
    return pyStrip(this.session_id_secret ?? "") || null;
  }

  /**
   * Whether the session store is configured. Throws a `ValueError` for a provider it does not
   * know, including "memory" (the client checks for "memory" first).
   */
  is_configured(): boolean {
    if (!this.enabled) return false;
    if (this.provider === "redis") return Boolean(this.redis_host);
    // TS-only (spec 05 §4.7): the Upstash client carries its own REST URL and token.
    if (this.provider === "upstash") return true;
    throw Object.assign(
      new Error(
        `Unknown session provider: '${this.provider}'. ` +
          "Supported providers: 'redis'. " +
          "Check the SESSION_PROVIDER environment variable.",
      ),
      { name: "ValueError" },
    );
  }

  /** The Redis connection URL. */
  get_redis_url(): string {
    const auth = this.redis_password ? `:${this.redis_password}@` : "";
    const protocol = this.redis_ssl ? "rediss" : "redis";
    return `${protocol}://${auth}${this.redis_host}:${this.redis_port}/${this.redis_db}`;
  }
}

export interface SessionConfig extends SessionConfigFields {}
