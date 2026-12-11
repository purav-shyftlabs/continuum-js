// Ported from tests/integration/test_memory_background_write.py @ continuum 2.1.0 (fa2f7de)
//
// A container-derived memory client is resolved LIVE on every use, so swapping the container's
// memory client after a SessionClient exists takes effect; an explicitly injected one is trusted
// for life. Python's integration file uses only mocks, so it runs as a unit test here against a
// stand-in container registered through the core locator. TestContainerWiring, TestShutdownDrain and
// the container-singleton repro are in packages/runtime/test/unit/memory-background-write.test.ts.
import {
  BackgroundTaskRegistry,
  type IContainer,
  setContainerLocator,
} from "@shyftlabs/continuum-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionClient, SessionConfig } from "../../src/index.js";
import { type FakeMemory, fakeMemory, fakeProvider, msg } from "./client-helpers.js";

// The members of Python's Container these tests touch: memory_client and background_tasks.
const container = {
  memoryClient: null as FakeMemory | null,
  backgroundTasks: new BackgroundTaskRegistry("test"),
};

describe("TestMemoryClientLiveResolution", () => {
  beforeEach(() => {
    container.memoryClient = null;
    container.backgroundTasks = new BackgroundTaskRegistry("test");
    setContainerLocator(() => container as unknown as IContainer);
  });
  afterEach(() => setContainerLocator(null));

  // require_principal is pinned off (the shipped default) so a local .env cannot gate these calls.
  const build = (mode: "sync" | "background" = "sync", provider = fakeProvider()) =>
    new SessionClient({
      sessionConfig: new SessionConfig({
        enabled: true,
        memory_write_mode: mode,
        require_principal: false,
      }),
      provider,
      autoInitialize: true,
      backgroundTasks: container.backgroundTasks,
    });

  it("test_swap_after_build_routes_writes_to_new_client", async () => {
    const oldMem = fakeMemory();
    container.memoryClient = oldMem;
    const sc = build();
    await sc.addMessage("sess-1234abcd", msg());
    expect(oldMem.add).toHaveBeenCalledOnce();

    const newMem = fakeMemory();
    container.memoryClient = newMem;
    await sc.addMessage("sess-1234abcd", msg());
    expect(newMem.add).toHaveBeenCalledOnce();
    expect(oldMem.add).toHaveBeenCalledOnce();
  });

  it("test_explicit_memory_client_is_not_overridden_by_container", async () => {
    container.memoryClient = fakeMemory();
    const explicit = fakeMemory();
    const sc = new SessionClient({
      sessionConfig: new SessionConfig({
        enabled: true,
        memory_write_mode: "sync",
        require_principal: false,
      }),
      memoryClient: explicit,
      provider: fakeProvider(),
    });
    await sc.addMessage("sess-1234abcd", msg());
    expect(explicit.add).toHaveBeenCalledTimes(1);
    container.memoryClient = fakeMemory();
    await sc.addMessage("sess-1234abcd", msg());
    expect(explicit.add).toHaveBeenCalledTimes(2);
  });

  it("test_swap_reflected_in_read_path", async () => {
    const oldMem = fakeMemory();
    container.memoryClient = oldMem;
    const sc = build();
    await sc.getRelevantMemories("sess-1234abcd", "who am i");
    expect(oldMem.search).toHaveBeenCalledOnce();

    const newMem = fakeMemory();
    container.memoryClient = newMem;
    await sc.getRelevantMemories("sess-1234abcd", "who am i");
    expect(newMem.search).toHaveBeenCalledOnce();
    expect(oldMem.search).toHaveBeenCalledOnce();
  });

  it("test_swap_reflected_in_background_write_mode", async () => {
    const oldMem = fakeMemory();
    container.memoryClient = oldMem;
    const sc = build("background");
    await sc.addMessage("sess-1234abcd", msg());
    await container.backgroundTasks.drain(5.0);
    expect(oldMem.add).toHaveBeenCalledOnce();

    const newMem = fakeMemory();
    container.memoryClient = newMem;
    await sc.addMessage("sess-1234abcd", msg());
    await container.backgroundTasks.drain(5.0);
    expect(newMem.add).toHaveBeenCalledOnce();
    expect(oldMem.add).toHaveBeenCalledOnce();
  });

  it("test_write_path_skips_disabled_memory_client", async () => {
    const disabled = fakeMemory();
    disabled.isEnabled = false;
    container.memoryClient = disabled;
    const provider = fakeProvider();
    const sc = build("sync", provider);
    await sc.addMessage("sess-1234abcd", msg());
    expect(disabled.add).not.toHaveBeenCalled();
    expect(provider.addMessage).toHaveBeenCalledOnce();
  });

  it("test_read_path_returns_empty_with_disabled_memory_client", async () => {
    const disabled = fakeMemory();
    disabled.isEnabled = false;
    container.memoryClient = disabled;
    const sc = build();
    expect(await sc.getRelevantMemories("sess-1234abcd", "q")).toEqual([]);
    expect(disabled.search).not.toHaveBeenCalled();
  });

  it("test_swap_to_none_disables_memory_writes_gracefully", async () => {
    const oldMem = fakeMemory();
    container.memoryClient = oldMem;
    const sc = build();
    await sc.addMessage("sess-1234abcd", msg());
    expect(oldMem.add).toHaveBeenCalledOnce();
    container.memoryClient = null;
    await sc.addMessage("sess-1234abcd", msg());
    expect(oldMem.add).toHaveBeenCalledOnce();
  });

  it("test_property_resolves_live_each_access", () => {
    const sc = build();
    const oldMem = fakeMemory();
    container.memoryClient = oldMem;
    expect(sc.memoryClient).toBe(oldMem);
    const newMem = fakeMemory();
    container.memoryClient = newMem;
    expect(sc.memoryClient).toBe(newMem);
    container.memoryClient = null;
    expect(() => sc.memoryClient).toThrow("MemoryClient is not available");
  });
});
