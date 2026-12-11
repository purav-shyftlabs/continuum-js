// Stand-ins for SDK interfaces that later work packages own. Every helper reaches them only through
// this file, so each block is replaced by a re-export once its owner lands:
//   container (getContainer/resetContainer) -> 06 (core container)
//   ToolCall, AgentResponse, TokenUsage -> 03-WP3 (@shyftlabs/continuum-llm) / 01
//   MCPServer, Tool, CallToolResult -> 04 (@shyftlabs/continuum-tools, @modelcontextprotocol/sdk types)

// ── settings, logging facade (03-WP2): landed in @shyftlabs/continuum-core ────────────
// vitest aliases @shyftlabs/continuum-* to src (vitest.config.ts), so tests and helpers share one singleton.
export {
  getLogger,
  LEVELS,
  type Level,
  LogRecord,
  type SettingsValues,
  settings,
} from "@shyftlabs/continuum-core";

// ── container (06) ───────────────────────────────────────────────────────────
export type Container = Record<string, unknown>;
let container: Container | null = null;
export function getContainer(): Container {
  container ??= {};
  return container;
}
export function resetContainer(): void {
  container = null;
}

// ── System One (07-WP1): landed in @shyftlabs/continuum-system-one ─────────────────────
export {
  clearClassifierCache,
  type Question as SystemOneQuestion,
  type QuestionKind,
  SystemOneCapabilities,
  SystemOneCapabilityError,
  SystemOneRawResult,
} from "@shyftlabs/continuum-system-one";

// ── LLM / agent data model (03-WP3, 01) ──────────────────────────────────────
export interface FunctionCall {
  name: string;
  arguments: string;
}
export interface ToolCall {
  id: string;
  type: "function";
  function: FunctionCall;
}
export interface AgentResponse {
  content: string;
  agentName: string;
  status: "success" | "error";
  usage?: unknown;
}

// ── MCP (04) ─────────────────────────────────────────────────────────────────
export interface Tool {
  name: string;
  description?: string;
  inputSchema: { type: "object"; [k: string]: unknown };
}
export interface CallToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}
export interface MCPServer {
  readonly name: string;
  contextConfig: Record<string, unknown>;
  connect(): Promise<void>;
  cleanup(): Promise<void>;
  listTools(metadata?: unknown): Promise<Tool[]>;
  callTool(name: string, args: Record<string, unknown> | null): Promise<CallToolResult>;
}
