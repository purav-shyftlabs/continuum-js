// Port of continuum/tools/util.py L94-719: MCPUtil (MCP tool -> ToolDefinition, invocation with
// spans and full artifact capture). Naming helpers live in naming.ts.
import {
  getLogger,
  isPlainObject,
  logContent,
  logOpts,
  pyJsonDumps,
  pyJsonLoads,
  pyRepr,
  pyStr,
} from "@shyftlabs/continuum-core";
import type { ToolDefinition } from "@shyftlabs/continuum-llm";
import { getProviderManager } from "@shyftlabs/continuum-observability";
import { MCPError, MCPToolError } from "./exceptions.js";
import type { MCPServer } from "./mcp/base.js";
import { extractMcpContent, pyModelDumpContent } from "./mcp-util-content.js";
import { buildNamespacedToolName, sanitizeNameComponent } from "./naming.js";
import { normalizeSchemaForLlm } from "./schema.js";
import { type MCPTool, MCPToolArtifact } from "./types.js";

export { extractMcpContent, pyModelDumpContent } from "./mcp-util-content.js";

const logger = getLogger("continuum.tools.util");

// Servers already reported for an auto-derived namespace prefix. Weak so a discarded server does
// not stay alive, and kept off the server so nothing is written onto a user-supplied instance.
const warnedDerivedNameServers = new WeakSet<object>();

/** An observability span as the provider manager returns it (a Langfuse span client). */
interface Span {
  end(body: Record<string, unknown>): unknown;
}

function startSpan(options: Parameters<ReturnType<typeof getProviderManager>["span"]>[0]) {
  const manager = getProviderManager();
  return manager.isEnabled ? ((manager.span(options) as Span | null) ?? null) : null;
}

const errorType = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** Options shared by {@link MCPUtil.getFunctionTools} and {@link MCPUtil.getAllFunctionTools}. */
export interface FunctionToolsOptions {
  /** Normalise schemas for LLM provider compatibility (default true). */
  normalizeSchemas?: boolean;
  /** All properties required, no additional properties; needs `normalizeSchemas` (default false). */
  strictMode?: boolean;
  /** Tool-filtering context forwarded to `listTools`. */
  metadata?: Record<string, unknown> | null;
  /**
   * Prefix each tool name with its server name, `<server>__<tool>` (default true). Must match the
   * `namespaceTools` setting of the {@link ToolExecutor}, so the LLM-facing names resolve.
   */
  namespaceTools?: boolean;
}

/** Tracing options of {@link MCPUtil.invokeMcpTool}. */
export interface InvokeOptions {
  /** Trace id for Langfuse correlation. */
  traceId?: string | null;
  /** Parent span id for nesting. */
  spanId?: string | null;
  /** Additional span metadata. */
  metadata?: Record<string, unknown> | null;
}

/** Set of utilities for interop between MCP and Orchestrator SDK tools. */
// biome-ignore lint/complexity/noStaticOnlyClass: Python API parity (MCPUtil.getFunctionTools, ...)
export class MCPUtil {
  /**
   * Get all function tools from a list of MCP servers. With `namespaceTools` false, duplicate tool
   * names across servers raise {@link MCPError}.
   */
  static async getAllFunctionTools(
    servers: readonly MCPServer[],
    options: FunctionToolsOptions = {},
  ): Promise<ToolDefinition[]> {
    const { namespaceTools = true, ...rest } = options;
    const tools: ToolDefinition[] = [];
    const toolNames = new Set<string>();
    for (const server of servers) {
      // Before delegating: the inner call warns for a pinned server too, and the once-per-server
      // guard would let that suppress this site's message, which is the accurate one.
      MCPUtil.warnIfServerNameIsDerived(server, namespaceTools);
      // Fetched unprefixed and namespaced here, so the prefix is applied exactly once.
      const serverTools = await MCPUtil.getFunctionTools(server, {
        ...rest,
        namespaceTools: false,
      });
      if (namespaceTools) {
        for (const def of serverTools) {
          def.function.name = buildNamespacedToolName(server.name, def.function.name);
        }
      } else {
        const names = new Set(serverTools.map((t) => t.function.name));
        const dup = [...names].filter((n) => toolNames.has(n));
        if (dup.length > 0) {
          // Python prints a set (hash order); sorted here so the message is stable.
          const set = `{${dup.sort().map(pyRepr).join(", ")}}`;
          throw new MCPError(`Duplicate tool names found across MCP servers: ${set}`, {
            serverName: server.name,
          });
        }
        for (const n of names) toolNames.add(n);
      }
      tools.push(...serverTools);
    }
    return tools;
  }

  /**
   * Report, once per server, a server identified by a label the transport invented. Namespacing
   * makes that label the prefix of every tool name, and pinning files the approvals under it, so
   * moving the server renames every tool and orphans every approval.
   */
  static warnIfServerNameIsDerived(server: MCPServer, namespaced: boolean): void {
    if (!server.nameIsDerived) return;
    const pinPath = (server as { trustConfig?: { pinPath?: unknown } | null }).trustConfig?.pinPath;
    const pinned = typeof pinPath === "string";
    if (!(namespaced || pinned)) return;
    if (warnedDerivedNameServers.has(server)) return;
    warnedDerivedNameServers.add(server);

    const consequences: string[] = [];
    if (namespaced) {
      consequences.push(
        `Its tools are namespaced with the prefix ${pyRepr(sanitizeNameComponent(server.name))}, so tool names change when the server moves and are truncated to fit the 64-character provider limit.`,
      );
    }
    if (pinned) {
      consequences.push(
        `Its approved tool catalogue is filed under that name in ${pinPath}, so moving the server orphans every approval and the agent then refuses it as unreviewed.`,
      );
    }
    logger.warning(
      "MCP server was created without name=, so it is identified by the auto-derived label %r, which encodes the transport and URL. %s Pass name='<short-stable-name>' to the server constructor.",
      server.name,
      consequences.join(" "),
    );
  }

  /** Get all function tools from a single MCP server (namespaced by default, like the executor). */
  static async getFunctionTools(
    server: MCPServer,
    options: FunctionToolsOptions = {},
  ): Promise<ToolDefinition[]> {
    const { normalizeSchemas = true, strictMode = false, metadata = null } = options;
    const namespaceTools = options.namespaceTools ?? true;
    const span = startSpan({
      name: "mcp.list_tools",
      input: { server: server.name },
      metadata: {
        server: server.name,
        normalize_schemas: normalizeSchemas,
        strict_mode: strictMode,
      },
      level: "DEFAULT",
    });
    try {
      const mcpTools = await server.listTools(metadata);
      const toolNames = mcpTools.map((t) => t.name);
      const defs = mcpTools.map((t) =>
        MCPUtil.toFunctionTool(t, server, normalizeSchemas, strictMode),
      );
      MCPUtil.warnIfServerNameIsDerived(server, namespaceTools);
      if (namespaceTools) {
        for (const def of defs)
          def.function.name = buildNamespacedToolName(server.name, def.function.name);
      }
      span?.end({
        output: { tool_count: toolNames.length, tool_names: toolNames },
        metadata: { server: server.name, tool_count: toolNames.length },
      });
      return defs;
    } catch (e) {
      span?.end({ metadata: { error: pyStr(e), error_type: errorType(e) }, level: "ERROR" });
      throw e;
    }
  }

  /**
   * Convert an MCP tool to a {@link ToolDefinition} usable with every major LLM provider. The
   * schema is normalised (arrays without `items`, objects without `properties`, ...) unless
   * `normalizeSchemas` is false; `properties: {}` is always ensured (OpenAI requires it).
   */
  static toFunctionTool(
    tool: MCPTool,
    _server: MCPServer | null,
    normalizeSchemas = true,
    strictMode = false,
  ): ToolDefinition {
    let schema: Record<string, unknown> = tool.inputSchema || {};
    if (normalizeSchemas) {
      try {
        schema = normalizeSchemaForLlm(schema, strictMode) as Record<string, unknown>;
        logger.debug("Normalized schema for tool '%s' (strict=%s)", tool.name, strictMode);
      } catch (e) {
        logger.warning(
          "Error normalizing schema for tool '%s': %s. Using original schema.",
          tool.name,
          e,
        );
        if (!("properties" in schema)) schema.properties = {};
      }
    } else if (!("properties" in schema)) {
      // Python mutates tool.inputSchema in place here; so does this.
      schema.properties = {};
    }
    return {
      type: "function",
      function: { name: tool.name, description: tool.description || "", parameters: schema },
    };
  }

  /**
   * Invoke an MCP tool and return the text for the LLM plus the full artifact: `_meta` (widget
   * templates), `structuredContent` (data for rendering) and the raw content items.
   *
   * @throws MCPToolError if the input is not JSON or the invocation fails.
   */
  static async invokeMcpToolWithArtifact(
    server: MCPServer,
    tool: MCPTool,
    inputJson: string,
    options: InvokeOptions = {},
  ): Promise<[string, MCPToolArtifact]> {
    let args: Record<string, unknown>;
    try {
      args = inputJson ? (pyJsonLoads(inputJson) as Record<string, unknown>) : {};
    } catch (e) {
      logger.debug("Invalid JSON input for tool %s: %s", tool.name, logContent(inputJson));
      throw new MCPToolError(`Invalid JSON input for tool ${tool.name}: ${inputJson}`, {
        serverName: server.name,
        toolName: tool.name,
        originalError: e as Error,
      });
    }
    logger.debug("Invoking MCP tool %s on server %s", tool.name, server.name);

    const start = performance.now();
    const span = startSpan({
      trace_id: options.traceId ?? null,
      parent_observation_id: options.spanId ?? null,
      name: `mcp.tool.${tool.name}`,
      input: { tool: tool.name, arguments: args, server: server.name },
      metadata: {
        tool_name: tool.name,
        server_name: server.name,
        tool_type: "mcp",
        ...(options.metadata || {}),
      },
      level: "DEFAULT",
    });

    try {
      let result: Awaited<ReturnType<MCPServer["callTool"]>>;
      try {
        result = await server.callTool(tool.name, args);
      } catch (e) {
        const msg = pyStr(e);
        if (
          msg.toLowerCase().includes("json") ||
          /Expecting value|Unterminated string|Expecting property name/.test(msg) ||
          errorType(e).includes("JSONDecodeError")
        ) {
          logger.error(
            "❌ MCP server returned invalid JSON response for tool '%s': %s",
            tool.name,
            logContent(msg),
            logOpts({
              extra: {
                tool_name: tool.name,
                server_name: server.name,
                error_type: errorType(e),
                is_json_error: true,
              },
            }),
          );
        }
        throw e;
      }
      const durationMs = performance.now() - start;
      const content = result.content;
      const sc = result.structuredContent;
      const meta = result._meta as Record<string, unknown> | undefined;
      logger.debug(
        "🔍 MCP tool %s raw response: has_structuredContent=%s, has_meta=%s, content_items=%s",
        tool.name,
        sc != null,
        meta != null,
        content ? content.length : 0,
      );

      let toolOutput: string;
      if (sc && Object.keys(sc).length > 0 && server.useStructuredContent) {
        toolOutput = pyJsonDumps(sc);
      } else {
        toolOutput = extractMcpContent(content);
        logger.debug(
          "MCP tool %s using extracted content for LLM text output (no structuredContent available)",
          tool.name,
        );
      }

      const rawContent =
        content && content.length > 0
          ? content.map(
              (item) =>
                (isPlainObject(item) ? pyModelDumpContent(item) : item) as Record<string, unknown>,
            )
          : null;
      const artifact = new MCPToolArtifact({
        toolName: tool.name,
        serverName: server.name,
        meta: meta && Object.keys(meta).length > 0 ? { ...meta } : null,
        structuredContent: sc == null ? null : { ...sc },
        textContent: toolOutput,
        rawContent,
        isError: result.isError ?? false,
        latencyMs: durationMs,
      });

      span?.end({
        output: toolOutput,
        metadata: {
          tool_name: tool.name,
          server_name: server.name,
          duration_ms: durationMs,
          success: true,
          has_meta: artifact.meta !== null,
          has_structured_content: artifact.structuredContent !== null,
          has_widget: artifact.hasWidget(),
        },
      });
      logger.debug(
        "MCP tool %s completed in %sms",
        tool.name,
        durationMs.toFixed(2),
        logOpts({ extra: { server: server.name, tool: tool.name, duration_ms: durationMs } }),
      );
      return [toolOutput, artifact];
    } catch (e) {
      const durationMs = performance.now() - start;
      logger.error(
        "Error invoking MCP tool %s on server %s: %s",
        tool.name,
        server.name,
        e,
        logOpts({ extra: { server: server.name, tool: tool.name, error: pyStr(e) } }),
      );
      span?.end({
        metadata: {
          tool_name: tool.name,
          server_name: server.name,
          duration_ms: durationMs,
          success: false,
          error: pyStr(e),
          error_type: errorType(e),
        },
        level: "ERROR",
      });
      throw new MCPToolError(`Error invoking MCP tool ${tool.name}: ${pyStr(e)}`, {
        serverName: server.name,
        toolName: tool.name,
        originalError: e as Error,
      });
    }
  }

  /** Invoke an MCP tool and return the text result (see {@link invokeMcpToolWithArtifact}). */
  static async invokeMcpTool(
    server: MCPServer,
    tool: MCPTool,
    inputJson: string,
    options: InvokeOptions = {},
  ): Promise<string> {
    const [text] = await MCPUtil.invokeMcpToolWithArtifact(server, tool, inputJson, options);
    return text;
  }
}
