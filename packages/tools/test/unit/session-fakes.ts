// Shared doubles for the session-server tests (04-WP3): the Python `_attach_session` AsyncMock
// session, the `_tool` factory and the `_captured_logs` collector.

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getLogger, Handler, type LogRecord } from "@shyftlabs/continuum-core";
import { type Mock, onTestFinished, vi } from "vitest";
import type {
  CallToolResult,
  MCPClientSession,
  MCPServerWithClientSession,
  MCPTool,
  Resource,
} from "../../src/index.js";

export const tool = (
  name: string,
  description: string | null,
  schema?: Record<string, unknown>,
): MCPTool => ({ name, description, inputSchema: schema ?? { type: "object", properties: {} } });

type AsyncFn<R> = Mock<(...args: unknown[]) => Promise<R>>;

/** An in-memory session (Python `AsyncMock` session); mutate `listResult.tools` to re-serve. */
export interface FakeSession {
  listResult: { tools: MCPTool[] };
  listTools: AsyncFn<{ tools: MCPTool[] }>;
  callTool: AsyncFn<CallToolResult>;
  listPrompts: AsyncFn<{ prompts: Record<string, unknown>[] }>;
  getPrompt: AsyncFn<{ messages: Record<string, unknown>[] }>;
  listResources: AsyncFn<{ resources: Resource[] }>;
  readResource: AsyncFn<{ contents: Record<string, unknown>[] }>;
}

/** A {@link FakeSession} whose `listTools` resolves to `{tools}`. */
export function fakeSession(tools: MCPTool[] = []): FakeSession {
  const listResult = { tools };
  return {
    listResult,
    listTools: vi.fn(async () => listResult),
    callTool: vi.fn(async () => ({ content: [] })),
    listPrompts: vi.fn(async () => ({ prompts: [] })),
    getPrompt: vi.fn(async () => ({ messages: [] })),
    listResources: vi.fn(async () => ({ resources: [] })),
    readResource: vi.fn(async () => ({ contents: [] })),
  };
}

/** Give the server a fake session serving `tools`; returns the session. */
export function serve(server: MCPServerWithClientSession, tools: MCPTool[]): FakeSession {
  const session = fakeSession(tools);
  server.session = session as unknown as MCPClientSession;
  return session;
}

class Collector extends Handler {
  readonly records: LogRecord[] = [];
  emit(record: LogRecord): void {
    this.records.push(record);
  }
}

export interface Captured {
  records: LogRecord[];
  stop(): void;
  /** Messages at WARNING or above. */
  warnings(): string[];
  /** Messages at exactly `level` (20 INFO, 30 WARNING). */
  at(level: number): string[];
}

/** Collect records of the given continuum loggers until `stop()` (or the end of the test). */
export function captureLogs(
  names: string[] = ["continuum.tools.mcp", "continuum.tools.pinning"],
): Captured {
  const handler = new Collector();
  const saved = names.map((n) => {
    const logger = getLogger(n);
    const level = logger.level;
    logger.addHandler(handler);
    logger.setLevel("DEBUG");
    return { logger, level };
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const { logger, level } of saved) {
      logger.removeHandler(handler);
      logger.level = level;
    }
  };
  onTestFinished(stop);
  const messages = (pred: (n: number) => boolean) =>
    handler.records.filter((r) => pred(r.levelno)).map((r) => r.getMessage());
  return {
    records: handler.records,
    stop,
    warnings: () => messages((n) => n >= 30),
    at: (level) => messages((n) => n === level),
  };
}

/** Run `fn` with logs captured; returns the capture (stopped). */
export async function withLogs(fn: () => Promise<unknown>, names?: string[]): Promise<Captured> {
  const logs = captureLogs(names);
  try {
    await fn();
  } finally {
    logs.stop();
  }
  return logs;
}

/** The rejection of `promise`, failing the test if it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

/** A real SDK server on the other end of an in-memory transport pair (for connect() paths). */
export async function inMemoryServer(
  setup?: (server: McpServer) => void,
): Promise<{ mcp: McpServer; transport: InMemoryTransport }> {
  const mcp = new McpServer({ name: "fake", version: "1.0.0" });
  setup?.(mcp);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverSide);
  return { mcp, transport: clientSide };
}

/** Make `server.connect()` use `transport` instead of building its own. */
export function useTransport(server: MCPServerWithClientSession, transport: unknown): void {
  vi.spyOn(
    server as unknown as { createTransport(): Promise<unknown> },
    "createTransport",
  ).mockResolvedValue(transport);
}
