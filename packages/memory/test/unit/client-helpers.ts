// Shared fakes for the MemoryClient tests: Python's `_mock_provider()` (a MagicMock spec'd on
// BaseMemoryProvider with AsyncMock methods) and `_make_client()`.
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { type Mock, vi } from "vitest";
import {
  type BaseMemoryProvider,
  MemoryAddResult,
  MemoryClient,
  MemoryConfig,
  type MemoryConfigInit,
  MemoryEntry,
  MemorySearchResult,
} from "../../src/index.js";

export interface MockProvider {
  isInitialized: boolean;
  providerName: string;
  supportsPreStoreFilter?: boolean;
  add: Mock;
  search: Mock;
  get: Mock;
  getAll: Mock;
  delete: Mock;
  deleteAll: Mock;
  update: Mock;
  history: Mock;
  reset: Mock;
  close: Mock;
}

export interface MockProviderOptions {
  addResult?: MemoryAddResult;
  searchResult?: MemorySearchResult;
  supportsPreStoreFilter?: boolean;
}

export function mockProvider(o: MockProviderOptions = {}): MockProvider {
  const added = o.addResult ?? new MemoryAddResult({ message: "Added", results: [{ id: "m-1" }] });
  const found =
    o.searchResult ??
    new MemorySearchResult({
      results: [new MemoryEntry({ id: "m-1", memory: "Test", score: 0.9 })],
      query: "",
      limit: 5,
      totalResults: 1,
    });
  return {
    isInitialized: true,
    providerName: "mock",
    supportsPreStoreFilter: o.supportsPreStoreFilter,
    add: vi.fn(async () => added),
    search: vi.fn(async () => found),
    get: vi.fn(async () => new MemoryEntry({ id: "m-1", memory: "Test" })),
    getAll: vi.fn(async () => [new MemoryEntry({ id: "m-1", memory: "Test" })]),
    delete: vi.fn(async () => true),
    deleteAll: vi.fn(async () => true),
    update: vi.fn(async () => new MemoryEntry({ id: "m-1", memory: "Updated" })),
    history: vi.fn(async () => [{ version: 1 }]),
    reset: vi.fn(async () => true),
    close: vi.fn(async () => undefined),
  };
}

export const asProvider = (p: MockProvider): BaseMemoryProvider =>
  p as unknown as BaseMemoryProvider;

export type Isolation = MemoryConfigInit["memory_isolation"];

export function makeClient(
  isolation: Isolation = "user",
  provider: MockProvider = mockProvider(),
  config: MemoryConfigInit = {},
): MemoryClient {
  return new MemoryClient({
    config: new MemoryConfig({ enabled: true, memory_isolation: isolation, ...config }),
    provider: asProvider(provider),
  });
}

/** The options object of the provider call `n` (default: the last one). */
export function optionsOf(m: Mock, n = -1): Record<string, unknown> {
  const calls = m.mock.calls;
  return (calls.at(n)?.at(-1) ?? {}) as Record<string, unknown>;
}

/** The first positional argument of the last provider call. */
export const firstArg = (m: Mock): unknown => m.mock.calls.at(-1)?.[0];

/** WARNING-and-above messages of continuum.memory.client for the current test. */
export function clientWarnings(): () => string[] {
  const logs = captureLogs({ logger: "continuum.memory.client" });
  return () => logs.records.filter((r) => r.levelno >= 30).map((r) => r.getMessage());
}

/** Identifier-like strings (never empty: an empty id is falsy and raises). */
export const anId: fc.Arbitrary<string> = fc.string({ minLength: 1, maxLength: 24 });

/** Free text, including astral and invisible characters. */
export const text: fc.Arbitrary<string> = fc.string({ unit: "grapheme", maxLength: 60 });

/** fast-check settings: the property tests stay cheap on a loaded host. */
export const runs: fc.Parameters<unknown> = { numRuns: 25 };
