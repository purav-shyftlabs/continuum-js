// Port of continuum/tools/mcp.py L139-264: the abstract MCPServer.

import type { MCPTool } from "../types.js";
import { ToolContextConfig } from "../types.js";

// Structural stand-ins for the `@modelcontextprotocol/sdk` result types: the SDK is an optional peer
// (04-WP3), so the public types do not depend on it; its types satisfy these.

/** A content block of a tool result (`TextContent`, `ImageContent`, ...). */
export interface MCPContent {
  type: string;
  [key: string]: unknown;
}

/** `mcp.types.CallToolResult`. */
export interface CallToolResult {
  content: MCPContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  [key: string]: unknown;
}

/** `mcp.types.ListPromptsResult`. */
export interface ListPromptsResult {
  prompts: Record<string, unknown>[];
  [key: string]: unknown;
}

/** `mcp.types.GetPromptResult`. */
export interface GetPromptResult {
  messages: Record<string, unknown>[];
  description?: string;
  [key: string]: unknown;
}

/** `mcp.types.Resource`. */
export interface Resource {
  uri: string;
  name: string;
  [key: string]: unknown;
}

/** Constructor options of {@link MCPServer}. */
export interface MCPServerOptions {
  /**
   * Whether to use `structuredContent` of a tool result. Defaults to false: most servers also put
   * it in `content`, so using it by default duplicates content.
   */
  useStructuredContent?: boolean;
  /** Automatic context-variable capture and injection; defaults to a fresh `ToolContextConfig()`. */
  contextConfig?: ToolContextConfig | null;
}

/** Base class for Model Context Protocol servers. */
export abstract class MCPServer {
  useStructuredContent: boolean;
  contextConfig: ToolContextConfig;

  constructor(options: MCPServerOptions = {}) {
    this.useStructuredContent = options.useStructuredContent ?? false;
    this.contextConfig = options.contextConfig || new ToolContextConfig();
  }

  /**
   * Connect to the server (spawn a subprocess, open a network connection, ...). The server stays
   * connected until `cleanup()` is called.
   */
  abstract connect(): Promise<void>;

  /** A readable name for the server. */
  abstract get name(): string;

  /**
   * URL `continuum mcp inspect` could review this server at, or null when the CLI cannot reach it
   * (it speaks streamable HTTP only). Transports it can review override this.
   */
  get reviewUrl(): string | null {
    return null;
  }

  /** Why `mcp inspect` cannot review this server, or null when it can. */
  get reviewUnavailableReason(): string | null {
    return "it is not reachable with a bare URL";
  }

  /**
   * True when no name was supplied and the transport invented one. Invented names become part of
   * every namespaced tool name, so they couple tool identity to the host and port.
   */
  get nameIsDerived(): boolean {
    return false;
  }

  /** Clean up the server (close a subprocess or a network connection). */
  abstract cleanup(): Promise<void>;

  /** List the tools available on the server; `metadata` is tool-filtering context. */
  abstract listTools(metadata?: Record<string, unknown> | null): Promise<MCPTool[]>;

  /** Invoke a tool on the server. */
  abstract callTool(
    toolName: string,
    args: Record<string, unknown> | null,
  ): Promise<CallToolResult>;

  /** List the prompts available on the server. */
  abstract listPrompts(): Promise<ListPromptsResult>;

  /** Get a specific prompt from the server. */
  abstract getPrompt(name: string, args?: Record<string, unknown> | null): Promise<GetPromptResult>;

  /** List the resources available on the server. */
  abstract listResources(): Promise<Resource[]>;

  /** Read a resource by URI; returns the text content. */
  abstract readResource(uri: string): Promise<string>;

  /**
   * `await using server = ...` cleans up on scope exit. Unlike Python's `async with`, it does not
   * connect: callers must `await server.connect()` themselves.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.cleanup();
  }
}
