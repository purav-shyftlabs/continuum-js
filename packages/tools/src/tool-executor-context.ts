// Port of continuum/tools/executor.py: context-variable capture and injection for ToolExecutor.
import {
  compareCodePoints,
  getLogger,
  isPlainObject,
  logContent,
  pyJsonLoads,
  pyRepr,
  pyStr,
} from "@shyftlabs/continuum-core";
import type { MCPServer } from "./mcp/base.js";
import { pyEq, pyTypeName } from "./schema.js";
import { COMMON_CONTEXT_VARIABLES, SENSITIVE_CONTEXT_VARIABLES } from "./tool-executor-support.js";
import type { MCPTool, ToolContextState } from "./types.js";

const logger = getLogger("continuum.tools.executor");

/** The namespace of a server's context variables: `contextConfig.namespace`, else its name. */
export function contextNamespace(server: MCPServer): string {
  return server.contextConfig?.namespace || server.name;
}

/** Walk a dot-notation path through nested objects; null when any step is missing. */
export function resolveJsonPath(data: Record<string, unknown>, path: string): unknown {
  let node: unknown = data;
  for (const part of path.split(".")) {
    if (!isPlainObject(node)) return null;
    node = Object.hasOwn(node, part) ? node[part] : null;
  }
  return node ?? null;
}

/**
 * Does `value` match the JSON schema `expectedType`? Python `isinstance` semantics: a boolean
 * passes `integer` and `number`; unknown types pass.
 */
export function validateInjectionType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "boolean" || (typeof value === "number" && Number.isInteger(value));
    case "number":
      return typeof value === "number" || typeof value === "boolean";
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true; // Unknown schema type: don't block on exotic types
  }
}

/** Inject stored context variables into the arguments (mutated and returned). */
export function injectContextVariables(
  state: ToolContextState,
  server: MCPServer,
  tool: MCPTool,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const config = server.contextConfig;
  if (config == null) return args;
  const namespace = contextNamespace(server);
  const properties = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>;
  const injected: string[] = [];
  for (const param of Object.keys(properties)) {
    const shouldInject =
      config.shouldInject(tool.name, param) ||
      (config.autoCaptureCommon && COMMON_CONTEXT_VARIABLES.has(param));
    if (!shouldInject) continue;
    const stored = state.get(namespace, param);
    if (stored === null || stored === undefined) continue;
    const expected = (properties[param] as Record<string, unknown> | undefined)?.type;
    if (expected && !validateInjectionType(stored, expected as string)) {
      logger.warning(
        "Skipping injection of %s: stored value type %s does not match schema type '%s'",
        param,
        pyTypeName(stored),
        expected,
      );
      continue;
    }
    if (Object.hasOwn(args, param)) {
      const override = config.getVariableConfig(param)?.overrideLlmValue ?? true;
      if (!override) continue;
      if (!pyEq(args[param], stored)) {
        logger.debug(
          "Overriding LLM-provided %s='%s' with stored value '%s'",
          param,
          logContent(args[param]),
          logContent(stored),
        );
        args[param] = stored;
        injected.push(`${param} (override)`);
      }
    } else {
      args[param] = stored;
      injected.push(param);
    }
  }
  if (injected.length > 0) {
    logger.info("💉 Injected context variables into %s: %s", tool.name, injected.join(", "));
  }
  return args;
}

/** Capture context variables from a tool result (`toolName` is the server's RAW name). */
export function captureContextVariables(
  state: ToolContextState,
  server: MCPServer,
  toolName: string,
  result: string,
): void {
  const config = server.contextConfig;
  if (config == null) return;
  const namespace = contextNamespace(server);
  let data: unknown;
  try {
    data = pyJsonLoads(result);
  } catch (e) {
    logger.warning(
      "⚠️ Failed to parse tool result JSON for context capture (%s): %s. Result preview: %s",
      toolName,
      e,
      logContent(result),
    );
    return;
  }
  if (!isPlainObject(data)) return;
  const captured: string[] = [];
  const display = (name: string, value: unknown, sensitive: boolean) =>
    `${name}=${sensitive ? "****" : [...pyStr(value)].slice(0, 30).join("")}`;

  // Variables with a json_path first (explicit nested extraction).
  for (const v of config.variables) {
    if (v.jsonPath === null || !config.shouldCapture(toolName, v.name)) continue;
    const value = resolveJsonPath(data, v.jsonPath);
    if (value === null) continue;
    const sensitive = SENSITIVE_CONTEXT_VARIABLES.has(v.name) || v.sensitive;
    state.set(namespace, v.name, value, config.getScope(v.name), sensitive);
    captured.push(display(v.name, value, sensitive));
  }
  const jsonPathNames = new Set(
    config.variables.filter((v) => v.jsonPath !== null).map((v) => v.name),
  );
  for (const [key, value] of Object.entries(data)) {
    if (value === null || jsonPathNames.has(key)) continue;
    let scope: "session" | "run" = "session";
    if (config.shouldCapture(toolName, key)) scope = config.getScope(key);
    else if (!(config.autoCaptureCommon && COMMON_CONTEXT_VARIABLES.has(key))) continue;
    const sensitive = SENSITIVE_CONTEXT_VARIABLES.has(key);
    state.set(namespace, key, value, scope, sensitive);
    captured.push(display(key, value, sensitive));
  }
  if (captured.length > 0) {
    logger.info("📥 Captured context variables from %s: %s", toolName, captured.join(", "));
  }
}

/** Report capture_from / inject_into entries that name no real tool (an exact-string no-op). */
export function warnOnUnmatchedContextToolNames(server: MCPServer, mcpTools: MCPTool[]): void {
  const config = server.contextConfig;
  if (config == null || !config.variables?.length) return;
  const available = new Set(mcpTools.map((t) => t.name));
  const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort(compareCodePoints);
  for (const v of config.variables) {
    for (const [field, configured] of [
      ["capture_from", v.captureFrom],
      ["inject_into", v.injectInto],
    ] as const) {
      if (!configured?.length) continue; // null => all tools; [] => nothing to check
      const unmatched = sorted(configured.filter((n) => !available.has(n)));
      if (unmatched.length > 0) {
        logger.warning(
          "ToolContextVariable '%s' on server '%s': %s names no such tool %s. Available: %s. Use the server's own tool names, not the namespaced keys.",
          v.name,
          server.name,
          field,
          pyRepr(unmatched),
          pyRepr(sorted(available)),
        );
      }
    }
  }
}
