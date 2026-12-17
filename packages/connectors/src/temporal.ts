// Port of continuum/connectors/temporal.py: owns the Temporal client connect.
//
// A "we own the client" connector: connect() returns a live `@temporalio/client` Client, so this is
// the single place Temporal connections are opened (local Docker, a custom host, or Temporal Cloud
// with TLS + API key). `@temporalio/client` is an optional peer, imported inside connect(), so
// mode / describe / config work without it. Python's pydantic data converter maps to the default
// TS JSON payload converter (spec 04 §4).
import { getLogger, maskValue, pyStr } from "@shyftlabs/continuum-core";
import { TemporalConfig, TemporalConnectionError } from "@shyftlabs/continuum-temporal/types";
import type { Client } from "@temporalio/client";
import { BaseConnector, ConnectionMode, type ConnectorDescription } from "./base.js";

const logger = getLogger("continuum.connectors.temporal");

/** The connection fields the connector reads; `TemporalConfig` satisfies it. */
export interface TemporalConnectionSettings {
  enabled: boolean;
  host: string;
  namespace: string;
  tls: boolean;
  api_key: string | null;
}

/** Connector that opens and probes the Temporal client. */
export class TemporalConnector extends BaseConnector<Client> {
  override readonly name: string = "temporal";

  /** Hosts treated as a local Docker deployment. */
  static readonly LOCAL_HOSTS: ReadonlySet<string> = new Set([
    "localhost",
    "127.0.0.1",
    "::1",
    "temporal",
  ]);

  private readonly config: TemporalConnectionSettings;
  private client: Client | null = null;

  constructor(config?: TemporalConnectionSettings | null) {
    super();
    this.config = config ?? TemporalConfig.fromSettings();
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  isConfigured(): boolean {
    return Boolean(this.config.host);
  }

  get mode(): ConnectionMode {
    if (!this.config.enabled) return ConnectionMode.DISABLED;
    // TLS or an API key means a managed/cloud endpoint (Temporal Cloud).
    if (this.config.tls || this.config.api_key) return ConnectionMode.CLOUD;
    const hostname = this.config.host.split(":", 1)[0] ?? "";
    if (TemporalConnector.LOCAL_HOSTS.has(hostname)) return ConnectionMode.LOCAL_DOCKER;
    return ConnectionMode.CUSTOM;
  }

  /**
   * Open and return a Temporal client (config defaults when not given).
   * @throws TemporalConnectionError when the connection fails.
   */
  async connect(host?: string | null, namespace?: string | null): Promise<Client> {
    const targetHost = host || this.config.host;
    const targetNs = namespace || this.config.namespace;
    // webpackIgnore: bundlers (webpack, Turbopack) fail the build when this optional peer is missing.
    const { Client, Connection } = await import(/* webpackIgnore: true */ "@temporalio/client");
    try {
      const connection = await Connection.connect({
        address: targetHost,
        tls: this.config.tls ? true : undefined,
        apiKey: this.config.api_key || undefined,
      });
      this.client = new Client({ connection, namespace: targetNs });
      logger.info("Connected to Temporal at %s (ns=%s)", targetHost, targetNs);
      return this.client;
    } catch (e) {
      throw new TemporalConnectionError(
        `Failed to connect to Temporal at ${targetHost}: ${pyStr(e)}`,
        {
          host: targetHost,
          namespace: targetNs,
          originalError: e instanceof Error ? e : null,
        },
      );
    }
  }

  /** Connect as the liveness check: false on failure, never throws. */
  override async aping(): Promise<boolean> {
    try {
      await this.connect();
      return true;
    } catch (e) {
      logger.debug("Temporal connector aping failed: %s", pyStr(e));
      return false;
    }
  }

  override describe(): ConnectorDescription {
    const key = this.config.api_key;
    return {
      ...super.describe(),
      host: this.config.host,
      namespace: this.config.namespace,
      tls: this.config.tls,
      api_key: key ? maskValue(key) : null,
    };
  }
}
