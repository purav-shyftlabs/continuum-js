// TS-only: shared fakes and generators for the ported service tests (ToolService, MemoryService,
// SessionService): a scripted tool executor, a memory client over real MemoryEntry rows, a session
// client, and identifier/label generators.

import type { ToolCall } from "@shyftlabs/continuum-llm";
import { MemoryEntry, MemorySearchResult } from "@shyftlabs/continuum-memory";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { type Mock, vi } from "vitest";
import {
  AgentConfig,
  type AgentConfigInit,
  AgentMemoryConfig,
  type AgentMemoryConfigInit,
  BaseAgent,
  type MemoryServiceClient,
  type SessionServiceClient,
} from "../../src/index.js";

export const runs = { numRuns: 20 } as const;

/** Lower-case identifiers (tool, server, agent names); never contain the `__` separator. */
export const ident: fc.Arbitrary<string> = fc.stringMatching(
  /^[a-z][a-z0-9]{0,6}(_[a-z0-9]{1,6}){0,2}$/,
);
/** Data labels. */
export const label: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9-]{0,9}$/);
/** Free text, including non-ASCII. */
export const text: fc.Arbitrary<string> = fc.string({
  unit: "grapheme",
  minLength: 1,
  maxLength: 40,
});

export function toolCall(name: string, id = "tc-1", args = "{}"): ToolCall {
  return { id, type: "function", function: { name, arguments: args } };
}

export interface FakeExecutor {
  toolRegistry: Map<string, [{ name: string }, object]>;
  executeToolCalls: Mock;
}

/** A tool executor whose registry holds `names` and which answers every call with "done". */
export function fakeExecutor(names: readonly string[], server = "server"): FakeExecutor {
  return {
    toolRegistry: new Map(names.map((n) => [n, [{ name: server }, {}]])),
    executeToolCalls: vi.fn(async (calls: ToolCall[]) => [
      { role: "tool", tool_call_id: calls[0]?.id, content: "done" },
    ]),
  };
}

/** A BaseAgent with `config` and an optional fake executor attached. */
export function agentWith(
  config: AgentConfigInit = {},
  executor: FakeExecutor | null = null,
  memory: AgentMemoryConfigInit = {},
  name = "prov-agent",
): BaseAgent {
  const agent = new BaseAgent({
    name,
    instructions: "test",
    config: new AgentConfig(config),
    memoryConfig: new AgentMemoryConfig(memory),
  });
  agent.toolExecutor = executor as unknown as BaseAgent["toolExecutor"];
  return agent;
}

/** A memory row; `labels` (any value) is stamped as its provenance when given. */
export function row(i: number, labels?: unknown, userId: string | null = "u1"): MemoryEntry {
  const metadata = labels === undefined ? {} : { _data_labels: labels };
  return new MemoryEntry({ id: `row-${i}`, memory: `fact-${i}`, metadata, userId, score: 0.9 });
}

export type FakeMemoryClient = MemoryServiceClient & { search: Mock };

/** A memory client in `isolation` mode returning `rows` from every search. */
export function memoryClient(isolation = "user", rows: MemoryEntry[] = [row(0)]): FakeMemoryClient {
  return {
    config: { memory_isolation: isolation },
    search: vi.fn(
      async () =>
        new MemorySearchResult({
          results: [...rows],
          query: "q",
          limit: 5,
          totalResults: rows.length,
        }),
    ),
  };
}

/** The options object of the last `search` call. */
export const searchOptions = (mc: FakeMemoryClient): Record<string, unknown> =>
  (mc.search.mock.calls.at(-1)?.[1] ?? {}) as Record<string, unknown>;

export type FakeSessionClient = SessionServiceClient & {
  addMessage: Mock;
  getConversationHistory: Mock;
  getSessionMetadata: Mock;
  updateSessionMetadata: Mock;
};

/** A session client; every store method rejects with `failure` when given. */
export function sessionClient(failure?: unknown, isEnabled = true): FakeSessionClient {
  const fn = (value: unknown) =>
    vi.fn(async () => {
      if (failure !== undefined) throw failure;
      return value;
    });
  return {
    isEnabled,
    addMessage: fn(undefined),
    getConversationHistory: fn([]),
    getSessionMetadata: fn(null),
    updateSessionMetadata: fn(true),
  } as unknown as FakeSessionClient;
}

/** WARNING-and-above messages of `logger` for the current test. */
export function warningsOf(logger: string): () => string[] {
  const logs = captureLogs({ logger });
  return () => logs.records.filter((r) => r.levelno >= 30).map((r) => r.getMessage());
}
