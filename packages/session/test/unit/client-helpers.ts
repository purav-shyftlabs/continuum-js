// Fakes for the SessionClient tests (Python MagicMock/AsyncMock collaborators).
import { PyDateTime } from "@shyftlabs/continuum-core";
import { type Mock, vi } from "vitest";
import {
  type BaseSessionProvider,
  type ChatMessage,
  type MemoryClientLike,
  MemorySessionProvider,
  SessionClient,
  SessionConfig,
  type SessionConfigInit,
  SessionMetadata,
} from "../../src/index.js";

/** Metadata of a session owned by `user-1` (Python `_metadata`). */
export function metadata(
  sessionId = "sess-1234abcd",
  userId: string | null = "user-1",
): SessionMetadata {
  const now = PyDateTime.now();
  return new SessionMetadata({
    sessionId,
    userId,
    agentId: "agent-1",
    conversationId: "conv-1",
    createdAt: now,
    lastAccessedAt: now,
  });
}

export const msg = (content = "My name is Tom"): ChatMessage => ({ role: "user", content });

/** A provider whose methods are vi.fn() mocks (Python `MagicMock()` + `AsyncMock`s). */
export type FakeProvider = BaseSessionProvider & {
  addMessage: ReturnType<typeof vi.fn>;
  getSessionMetadata: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

export function fakeProvider(): FakeProvider {
  return {
    addMessage: vi.fn(async () => undefined),
    getSessionMetadata: vi.fn(async () => metadata()),
    close: vi.fn(async () => undefined),
    isInitialized: true,
  } as unknown as FakeProvider;
}

/** A memory client double: `add` resolves with no facts unless replaced. */
export type FakeMemory = MemoryClientLike & {
  isEnabled: boolean;
  add: Mock<MemoryClientLike["add"]>;
  search: Mock<MemoryClientLike["search"]>;
  delete: Mock<MemoryClientLike["delete"]>;
  close: Mock<() => Promise<void>>;
};

export function fakeMemory(add?: Mock): FakeMemory {
  return {
    isEnabled: true,
    add: add ?? vi.fn(async () => ({ results: [] })),
    search: vi.fn(async () => ({ results: [] })),
    delete: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as FakeMemory;
}

/** A promise gate (Python `asyncio.Event`). */
export function gate(): { wait: Promise<void>; set: () => void } {
  let set!: () => void;
  const wait = new Promise<void>((resolve) => {
    set = resolve;
  });
  return { wait, set };
}

/** A memory-provider client with the ownership posture stated, not inherited (Python `_client`). */
export function memoryClient(init: SessionConfigInit = {}): SessionClient {
  const cfg = new SessionConfig({
    enabled: true,
    provider: "memory",
    hash_session_ids: false,
    ...init,
  });
  const client = new SessionClient({
    sessionConfig: cfg,
    memoryClient: null,
    autoInitialize: false,
  });
  client.setProvider(new MemorySessionProvider(cfg));
  client._initialized = true;
  return client;
}

/** A 64-hex-char HMAC secret (the value the Python tests use). */
export const SECRET = "d27d3f15bdd2236ac32c8333ddc38b0546f49a7db0276293b93ae4174d597641";
