// Ported from tests/integration/test_memory_background_write.py @ continuum 2.1.0 (fa2f7de)
//
// The container-level contracts: the container-built SessionClient schedules background memory writes
// on the container's registry, and shutdown() drains them before closing the memory client. The other
// TestMemoryClientLiveResolution tests run against a stand-in container in
// packages/session/test/unit/memory-background-write.test.ts. Python's file uses only mocks, so it
// runs as a unit test here.
import { SessionClient, SessionConfig } from "@shyftlabs/continuum-session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeMemory, fakeProvider, gate, msg } from "../../../session/test/unit/client-helpers.js";
import { Container, ContainerConfig, getContainer, resetContainer } from "../../src/index.js";

// require_principal is pinned off (the shipped default) so a local .env cannot gate these calls.
const sessionConfig = (mode: "sync" | "background") => ({
  enabled: true,
  memory_write_mode: mode,
  require_principal: false,
});

describe("TestContainerWiring", () => {
  it("test_container_injects_registry_into_session_client", async () => {
    resetContainer();
    const container = getContainer(
      new ContainerConfig({
        enableMemory: true,
        enableSession: true,
        sessionConfig: sessionConfig("background"),
      }),
    );
    container.setMemoryClient(fakeMemory());
    try {
      const sessionClient = container.sessionClient;
      expect(sessionClient).not.toBeNull();
      sessionClient?.setProvider(fakeProvider());

      await sessionClient?.addMessage("sess-1234abcd", msg());

      expect(container.backgroundTasks.size).toBe(1);
      await container.backgroundTasks.drain(5.0);
      expect(container.backgroundTasks.size).toBe(0);
    } finally {
      resetContainer();
    }
  });
});

describe("TestShutdownDrain", () => {
  // Builds a session client on the container's shared registry (background mode).
  function wire(add: () => Promise<unknown>) {
    const container = new Container(new ContainerConfig());
    const mem = fakeMemory(vi.fn(add));
    container.setMemoryClient(mem);
    const sessionClient = new SessionClient({
      sessionConfig: new SessionConfig(sessionConfig("background")),
      memoryClient: mem,
      provider: fakeProvider(),
      autoInitialize: false,
      backgroundTasks: container.backgroundTasks,
    });
    container.setSessionClient(sessionClient);
    return { container, mem, sessionClient };
  }

  it("test_pending_background_write_completes_on_shutdown", async () => {
    const events: string[] = [];
    const g = gate();
    const { container, mem, sessionClient } = wire(async () => {
      await g.wait;
      events.push("add_done");
      return { results: [] };
    });
    mem.close.mockImplementation(async () => {
      events.push("close");
    });
    try {
      await sessionClient.addMessage("sess-1234abcd", msg());
      // Python's await_count == 0: the gated write has not finished (JS starts it synchronously).
      expect(events).toEqual([]);
      expect(container.backgroundTasks.size).toBe(1);

      setTimeout(g.set, 50);
      await container.shutdown();

      expect(events).toEqual(["add_done", "close"]);
      expect(mem.add).toHaveBeenCalledTimes(1);
      expect(mem.close).toHaveBeenCalledTimes(1);
      expect(container.backgroundTasks.size).toBe(0);
    } finally {
      container.reset();
    }
  });

  it("test_shutdown_stays_clean_when_background_write_raises", async () => {
    const g = gate();
    const { container, mem, sessionClient } = wire(async () => {
      await g.wait;
      throw new Error("mem0 add failed");
    });
    try {
      await sessionClient.addMessage("sess-1234abcd", msg());
      expect(container.backgroundTasks.size).toBe(1);

      setTimeout(g.set, 50);
      await container.shutdown();

      expect(mem.close).toHaveBeenCalledTimes(1);
      expect(container.backgroundTasks.size).toBe(0);
    } finally {
      container.reset();
    }
  });

  it("test_shutdown_with_no_pending_writes_is_clean", async () => {
    const container = new Container(new ContainerConfig());
    container.setMemoryClient(fakeMemory());
    try {
      await container.shutdown();
      expect(container.backgroundTasks.size).toBe(0);
    } finally {
      container.reset();
    }
  });
});

describe("TestMemoryClientLiveResolution", () => {
  beforeEach(() => resetContainer());
  afterEach(() => resetContainer());

  it("test_bug_report_repro_through_container_singleton", async () => {
    const container = getContainer(
      new ContainerConfig({
        enableMemory: true,
        enableSession: true,
        sessionConfig: sessionConfig("sync"),
      }),
    );
    const oldMem = fakeMemory();
    container.setMemoryClient(oldMem);

    const sessionClient = container.sessionClient as SessionClient;
    sessionClient.setProvider(fakeProvider());

    await sessionClient.addMessage("sess-1234abcd", msg());
    expect(oldMem.add).toHaveBeenCalledTimes(1);

    const newMem = fakeMemory();
    container.setMemoryClient(newMem);

    expect(container.sessionClient?.memoryClient).toBe(newMem);
    await container.sessionClient?.addMessage("sess-1234abcd", msg());
    expect(newMem.add).toHaveBeenCalledTimes(1);
    expect(oldMem.add).toHaveBeenCalledTimes(1);
  });
});
