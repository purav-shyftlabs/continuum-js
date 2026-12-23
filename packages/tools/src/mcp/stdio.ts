// Port of continuum/tools/mcp.py L1282-1416: the stdio transport (Node/Bun/Deno only).
import { ValidationError } from "@shyftlabs/continuum-core";
import {
  MCPServerWithClientSession,
  type MCPServerWithClientSessionOptions,
  type MCPTransport,
} from "./session-server.js";

/** Mirrors `mcp.client.stdio.StdioServerParameters`. */
export interface MCPServerStdioParams {
  /** The executable to run to start the server, e.g. `node` or `python`. */
  command: string;
  /** Command line args, e.g. `["server.js", "--port", "8080"]`. */
  args?: string[];
  /** Environment for the server; merged over the SDK's safe default environment. */
  env?: Record<string, string>;
  /** Working directory of the process. */
  cwd?: string;
  /** Text encoding; the SDK transport is UTF-8 only, so anything else is rejected. */
  encoding?: string;
  /** Accepted for parity and ignored (the SDK decodes UTF-8 itself). */
  encodingErrorHandler?: "strict" | "ignore" | "replace";
}

/** Options of {@link MCPServerStdio}; `name` defaults to `stdio: <command>`. */
export interface MCPServerStdioOptions extends MCPServerWithClientSessionOptions {
  name?: string | null;
}

/** MCP server over the stdio transport (spawns a subprocess). */
export class MCPServerStdio extends MCPServerWithClientSession {
  readonly params: MCPServerStdioParams;
  private readonly _name: string;
  private readonly _nameIsDerived: boolean;

  constructor(params: MCPServerStdioParams, options: MCPServerStdioOptions = {}) {
    super(options);
    const encoding = params.encoding ?? "utf-8";
    if (!["utf-8", "utf8"].includes(encoding.toLowerCase())) {
      throw new ValidationError(
        `Unsupported stdio encoding '${encoding}': only utf-8 is supported`,
      );
    }
    this.params = { ...params, args: params.args ?? [] };
    this._name = options.name || `stdio: ${params.command}`;
    this._nameIsDerived = options.name == null;
  }

  protected async createTransport(): Promise<MCPTransport> {
    // Next.js sets NEXT_RUNTIME at build time: its edge build drops this Node-only (child_process) import.
    const stdio =
      process.env.NEXT_RUNTIME === "edge"
        ? null
        : await import("@modelcontextprotocol/sdk/client/stdio.js");
    if (!stdio)
      throw new Error("MCP stdio servers need Node.js: they cannot run on the edge runtime");
    const { StdioClientTransport } = stdio;
    const { command, args, env, cwd } = this.params;
    const transport = new StdioClientTransport({
      command,
      args,
      stderr: "inherit",
      ...(env !== undefined && { env }),
      ...(cwd !== undefined && { cwd }),
    });
    this.exactSchemas.tapStdio(transport);
    return transport as unknown as MCPTransport;
  }

  /** A readable name for the server. */
  get name(): string {
    return this._name;
  }

  override get nameIsDerived(): boolean {
    return this._nameIsDerived;
  }

  override get reviewUnavailableReason(): string | null {
    return "`mcp inspect` takes a URL and this server is a subprocess";
  }
}
