// Port of continuum/connectors/base.py: the uniform contract every external-service connector implements.
//
// A connector is the single place that knows how to reach one external service: whether it is
// enabled, how it is configured, which connection mode it uses, how to open a connection, how to
// probe it, and how to describe it (secrets masked). "We own the client" connectors (Redis, Temporal,
// Langfuse) return the live client from connect(); "a library owns the client" connectors (the vector
// store, whose client mem0 builds) return a probe-only client and expose a config producer.
import { getLogger, pyStr } from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.connectors.base");

/**
 * How a connector reaches its service. Inferred from configuration (presence of an API
 * key/token/TLS vs. default local ports).
 */
export const ConnectionMode = {
  /** Default host/ports, e.g. `continuum up`. */
  LOCAL_DOCKER: "local_docker",
  /** API key / token / TLS endpoint. */
  CLOUD: "cloud",
  /** Explicit non-default host, no cloud credential. */
  CUSTOM: "custom",
  /** Turned off by config. */
  DISABLED: "disabled",
} as const;

/** One of the {@link ConnectionMode} values. */
export type ConnectionMode = (typeof ConnectionMode)[keyof typeof ConnectionMode];

/** The common `describe()` fields, in Python's key order (part of the health JSON). */
export interface ConnectorDescription {
  name: string;
  enabled: boolean;
  configured: boolean;
  mode: ConnectionMode;
  [key: string]: unknown;
}

/**
 * Abstract base for all external-service connectors. Subclasses set `name` and implement the
 * abstract members; `aping` and `describe` have defaults most connectors keep.
 */
export abstract class BaseConnector<T = unknown> {
  /** Registry name of the service. */
  readonly name: string = "connector";

  /** Whether this connector is turned on by configuration. */
  abstract get isEnabled(): boolean;

  /** Whether the minimum settings needed to connect are present. */
  abstract isConfigured(): boolean;

  /** The connection mode inferred from configuration. */
  abstract get mode(): ConnectionMode;

  /** Open and return a connection/client. May throw on failure. */
  abstract connect(): Promise<T>;

  /**
   * Best-effort connectivity probe: resolves false on any failure, never throws. The default
   * attempts `connect()`; override when the service has a cheaper liveness check.
   */
  async aping(): Promise<boolean> {
    try {
      await this.connect();
      return true;
    } catch (e) {
      logger.debug("Connector '%s' aping failed: %s", this.name, pyStr(e));
      return false;
    }
  }

  /** A diagnostics summary. Override to add masked service specifics. */
  describe(): ConnectorDescription {
    return {
      name: this.name,
      enabled: this.isEnabled,
      configured: this.isConfigured(),
      mode: this.mode,
    };
  }
}
