// Port of continuum/tools/mcp.py L1417-1551: the legacy HTTP+SSE transport.
import { getLogger } from "@shyftlabs/continuum-core";
import {
  MCPServerWithClientSession,
  type MCPServerWithClientSessionOptions,
  type MCPTransport,
} from "./session-server.js";

const logger = getLogger("continuum.tools.mcp");

/** Mirrors the params of `mcp.client.sse.sse_client`. */
export interface MCPServerSseParams {
  /** The URL of the server. */
  url: string;
  /** Headers sent with every request, including the event stream. */
  headers?: Record<string, string>;
  /** HTTP timeout in seconds (default 5); accepted for parity, the per-request timeout governs. */
  timeout?: number;
  /** SSE read timeout in seconds (default 300); not supported by the SDK transport, ignored. */
  sseReadTimeout?: number;
}

/** Options of {@link MCPServerSse}; `name` defaults to `sse: <url>`. */
export interface MCPServerSseOptions extends MCPServerWithClientSessionOptions {
  name?: string | null;
}

/** MCP server over the HTTP with SSE transport. */
export class MCPServerSse extends MCPServerWithClientSession {
  readonly params: MCPServerSseParams;
  private readonly _name: string;
  private readonly _nameIsDerived: boolean;

  constructor(params: MCPServerSseParams, options: MCPServerSseOptions = {}) {
    super(options);
    this.params = params;
    this._name = options.name || `sse: ${params.url}`;
    this._nameIsDerived = options.name == null;
  }

  override get reviewUnavailableReason(): string | null {
    return "`mcp inspect` speaks streamable HTTP, not SSE";
  }

  // reviewUrl stays null -- inherited, deliberately not overridden.
  //
  // This server HAS a URL, but that is not the question reviewUrl answers. `continuum mcp
  // inspect` builds an MCPServerStreamableHttp unconditionally, so handing it an SSE endpoint
  // produces a command that parses, connects with the wrong protocol, and fails in a way that
  // reads like a broken server or a broken network. An SSE user gets the same offline route as
  // stdio, which works.
  //
  // This override existed in Python and returned params["url"], which was the fourth time this
  // feature printed a remedy that cannot run: the literal `URL` placeholder, the `--approve` flag
  // that never existed, `mcp approve` without `--pins`, and this. The shell-quoting test cannot
  // catch it -- the command is well-formed, it just talks a protocol the CLI does not speak.

  protected async createTransport(): Promise<MCPTransport> {
    const { SSEClientTransport } = await import("@modelcontextprotocol/sdk/client/sse.js");
    if (this.params.sseReadTimeout !== undefined) {
      logger.debug("sse_read_timeout is not supported by the TS SSE transport; ignored");
    }
    const { url, headers } = this.params;
    return new SSEClientTransport(new URL(url), {
      ...(headers !== undefined && { requestInit: { headers } }),
      fetch: this.exactSchemas.wrapFetch(),
    }) as unknown as MCPTransport;
  }

  /** A readable name for the server. */
  get name(): string {
    return this._name;
  }

  override get nameIsDerived(): boolean {
    return this._nameIsDerived;
  }
}
