// Port of continuum/connectors/langfuse.py: brings observability under the connector module.
//
// A "we own the client" connector: connect() returns a live `Langfuse` client (from the optional
// `langfuse` npm v3 peer), authenticated by the public/secret key pair. aping() checks the keys with
// one `GET {host}/api/public/projects` (Python's auth_check), so it needs only fetch and runs on edge
// runtimes. The LLM providers are intentionally not a connector: they are a per-request router.
import { getLogger, maskValue, pyStr } from "@shyftlabs/continuum-core";
import { ObservabilityConfig } from "@shyftlabs/continuum-observability";
import type { Langfuse } from "langfuse";
import { BaseConnector, ConnectionMode, type ConnectorDescription } from "./base.js";

const logger = getLogger("continuum.connectors.langfuse");

/** HTTP Basic credentials, UTF-8 encoded as the server decodes them. */
function basicAuth(user: string, password: string): string {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

/** Connector for the Langfuse observability backend. */
export class LangfuseConnector extends BaseConnector<Langfuse> {
  override readonly name: string = "langfuse";

  /** Host substrings that mean a self-hosted local Docker deployment. */
  static readonly LOCAL_HINTS: readonly string[] = ["localhost", "127.0.0.1", "://langfuse"];

  private readonly config: ObservabilityConfig;

  constructor(config?: ObservabilityConfig | null) {
    super();
    this.config = config ?? new ObservabilityConfig();
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  /** Langfuse authenticates with a public/secret key pair, for self-hosted and cloud alike. */
  isConfigured(): boolean {
    return Boolean(this.config.public_key && this.config.secret_key);
  }

  get mode(): ConnectionMode {
    if (!this.config.enabled) return ConnectionMode.DISABLED;
    const host = (this.config.host || "").toLowerCase();
    if (LangfuseConnector.LOCAL_HINTS.some((hint) => host.includes(hint))) {
      return ConnectionMode.LOCAL_DOCKER;
    }
    // Remote host with API keys: managed cloud (or a remote self-host).
    return ConnectionMode.CLOUD;
  }

  /** Build and return a Langfuse client from the configured keys/host. The caller shuts it down. */
  async connect(): Promise<Langfuse> {
    const { Langfuse } = await import("langfuse");
    const { debug, ...options } = this.config.toLangfuseKwargs();
    const client = new Langfuse(options);
    if (debug) client.debug(true);
    return client;
  }

  /** Verify the credentials against the projects endpoint: false on failure, never throws. */
  override async aping(): Promise<boolean> {
    try {
      const { public_key, secret_key, host } = this.config;
      if (!public_key || !secret_key) return false;
      const res = await fetch(`${host.replace(/\/+$/, "")}/api/public/projects`, {
        headers: { Authorization: basicAuth(public_key, secret_key) },
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { data?: unknown };
      return Array.isArray(body.data) && body.data.length > 0;
    } catch (e) {
      logger.debug("Langfuse connector aping failed: %s", pyStr(e));
      return false;
    }
  }

  override describe(): ConnectorDescription {
    const { host, public_key, secret_key } = this.config;
    return {
      ...super.describe(),
      host,
      public_key: public_key ? maskValue(public_key) : null,
      secret_key: secret_key ? maskValue(secret_key) : null,
    };
  }
}
