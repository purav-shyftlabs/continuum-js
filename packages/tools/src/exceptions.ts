// Port of continuum/tools/exceptions.py: error hierarchy for tools and MCP.
import { OrchestratorError, type OrchestratorErrorOptions } from "@shyftlabs/continuum-core";

/** Base exception for tool-related errors. */
export class ToolError extends OrchestratorError {
  static {
    ToolError.prototype.name = "ToolError";
  }
  static override readonly defaultMessage: string = "Tool error";
  static override readonly defaultErrorCode: string = "TOOL_ERROR";
}

/** Keyword arguments of {@link MCPError}: `server_name` / `tool_name` land in `context`. */
export interface MCPErrorOptions extends OrchestratorErrorOptions {
  serverName?: string | null;
  toolName?: string | null;
}

/** Raised when MCP operations fail. */
export class MCPError extends ToolError {
  static {
    MCPError.prototype.name = "MCPError";
  }
  static override readonly defaultMessage: string = "MCP error";
  static override readonly defaultErrorCode: string = "MCP_ERROR";

  constructor(message?: string | null, options: MCPErrorOptions = {}) {
    const { serverName, toolName, ...rest } = options;
    // Python `kwargs.pop("context", {}) or {}`: the caller's dict is reused and extended.
    const context = rest.context || {};
    if (serverName) context.server_name = serverName;
    if (toolName) context.tool_name = toolName;
    super(message, { ...rest, context });
  }
}

/** Raised when MCP connection fails. */
export class MCPConnectionError extends MCPError {
  static {
    MCPConnectionError.prototype.name = "MCPConnectionError";
  }
  static override readonly defaultMessage: string = "MCP connection error";
  static override readonly defaultErrorCode: string = "MCP_CONNECTION_ERROR";
}

/** Raised when MCP tool invocation fails. */
export class MCPToolError extends MCPError {
  static {
    MCPToolError.prototype.name = "MCPToolError";
  }
  static override readonly defaultMessage: string = "MCP tool error";
  static override readonly defaultErrorCode: string = "MCP_TOOL_ERROR";
}

/**
 * Raised when a server has no approved tool catalogue (security finding F3).
 *
 * Deliberately *not* an {@link MCPConnectionError}: nothing is wrong with the connection, and
 * reporting it as one sends the reader to the network.
 */
export class MCPServerUnreviewedError extends MCPError {
  static {
    MCPServerUnreviewedError.prototype.name = "MCPServerUnreviewedError";
  }
  static override readonly defaultMessage: string =
    "MCP server tool catalogue has not been reviewed";
  static override readonly defaultErrorCode: string = "MCP_SERVER_UNREVIEWED";

  /**
   * The shell commands that resolve *this* server, already shell-quoted. A plain attribute, never
   * `context`: `toString()` renders every context entry inline, which would mangle the block.
   */
  commands: string | null;

  constructor(
    message?: string | null,
    options: MCPErrorOptions & { commands?: string | null } = {},
  ) {
    const { commands, ...rest } = options;
    super(message, rest);
    this.commands = commands ?? null;
  }
}

/**
 * Raised when tool arguments do not satisfy the tool's declared schema (security finding F5).
 *
 * Deliberately *not* an {@link MCPError}: the argument is wrong, and the model is the one that can
 * fix it, so callers envelope this as `isError` for the model to read and correct.
 */
export class ToolArgumentError extends ToolError {
  static {
    ToolArgumentError.prototype.name = "ToolArgumentError";
  }
  static override readonly defaultMessage: string =
    "Tool argument does not match the declared schema";
  static override readonly defaultErrorCode: string = "TOOL_ARGUMENT_ERROR";
}
