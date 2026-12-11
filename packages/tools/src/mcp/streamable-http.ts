// Port of continuum/tools/mcp.py L1553-1721: the streamable HTTP transport (edge-capable).
import { getLogger } from "@shyftlabs/continuum-core";
import {
  MCPServerWithClientSession,
  type MCPServerWithClientSessionOptions,
  type MCPTransport,
} from "./session-server.js";

const logger = getLogger("continuum.tools.mcp");

/** Mirrors the params of `mcp.client.streamable_http.streamablehttp_client`. */
export interface MCPServerStreamableHttpParams {
  /** The URL of the server. */
  url: string;
  /** Headers sent with every request. */
  headers?: Record<string, string>;
  /** HTTP timeout in seconds (default 5); accepted for parity, the per-request timeout governs. */
  timeout?: number;
  /** SSE read timeout in seconds (default 300); not supported by the SDK transport, ignored. */
  sseReadTimeout?: number;
  /** Terminate the server session (HTTP DELETE) on cleanup. Default true. */
  terminateOnClose?: boolean;
  /** Custom fetch for every request (replaces Python's `httpx_client_factory`). */
  fetch?: typeof fetch;
}

/** Options of {@link MCPServerStreamableHttp}; `name` defaults to `streamable_http: <url>`. */
export interface MCPServerStreamableHttpOptions extends MCPServerWithClientSessionOptions {
  name?: string | null;
}

/** MCP server over the streamable HTTP transport. */
export class MCPServerStreamableHttp extends MCPServerWithClientSession {
  readonly params: MCPServerStreamableHttpParams;
  private readonly _name: string;
  private readonly _nameIsDerived: boolean;

  constructor(params: MCPServerStreamableHttpParams, options: MCPServerStreamableHttpOptions = {}) {
    super(options);
    this.params = params;
    this._name = options.name || `streamable_http: ${params.url}`;
    this._nameIsDerived = options.name == null;
  }

  /**
   * The URL, but only when `continuum mcp inspect` could connect with it: that command sends a
   * bare URL, so a server needing headers or a custom fetch client is unreachable for it. A custom
   * timeout changes neither reachability nor the descriptions, so it stays reviewable.
   */
  override get reviewUrl(): string | null {
    return this.reviewUnavailableReason !== null ? null : this.params.url;
  }

  /** Null when a bare URL is enough; split from reviewUrl so the two cannot disagree. */
  override get reviewUnavailableReason(): string | null {
    const { headers, fetch } = this.params;
    if (headers && Object.keys(headers).length > 0) {
      return "`mcp inspect` sends a bare URL and this server needs headers";
    }
    if (fetch) return "`mcp inspect` cannot use this server's custom fetch client";
    return null;
  }

  protected async createTransport(): Promise<MCPTransport> {
    const { StreamableHTTPClientTransport } = await import(
      "@modelcontextprotocol/sdk/client/streamableHttp.js"
    );
    if (this.params.sseReadTimeout !== undefined) {
      logger.debug(
        "sse_read_timeout is not supported by the TS streamable HTTP transport; ignored",
      );
    }
    const { url, headers, fetch } = this.params;
    return new StreamableHTTPClientTransport(new URL(url), {
      ...(headers !== undefined && { requestInit: { headers } }),
      fetch: this.exactSchemas.wrapFetch(fetch),
    }) as unknown as MCPTransport;
  }

  protected override async closeClient(client: { close(): Promise<void> }): Promise<void> {
    const transport = this.currentTransport as { terminateSession?: () => Promise<void> } | null;
    if ((this.params.terminateOnClose ?? true) && transport?.terminateSession) {
      try {
        await transport.terminateSession();
      } catch (e) {
        logger.warning("Session termination failed: %s", e);
      }
    }
    await client.close();
  }

  /** A readable name for the server. */
  get name(): string {
    return this._name;
  }

  override get nameIsDerived(): boolean {
    return this._nameIsDerived;
  }
}
