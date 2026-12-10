// Ported from tests/unit/test_issue03_tools_infra.py @ continuum 2.1.0 (fa2f7de)
// TestContextVariableTypeValidation and TestLifecycleExceptionHandling port with 04-WP4.
import { describe, expect, it } from "vitest";
import { ToolContextState } from "../../src/index.js";

describe("TestToolContextStateThreadSafety", () => {
  it("test_set_and_get_basic", () => {
    const state = new ToolContextState();
    state.set("ns1", "key1", "value1");
    expect(state.get("ns1", "key1")).toBe("value1");
  });

  it("test_get_default", () => {
    const state = new ToolContextState();
    expect(state.get("ns1", "missing", "default")).toBe("default");
  });

  it("test_has", () => {
    const state = new ToolContextState();
    state.set("ns1", "key1", "val");
    expect(state.has("ns1", "key1")).toBe(true);
    expect(state.has("ns1", "missing")).toBe(false);
  });

  it("test_concurrent_set_and_get", async () => {
    // JS is single-threaded: interleaved async writers and readers stand in for the threads, and
    // the synchronous methods are atomic between awaits.
    const state = new ToolContextState();
    const errors: unknown[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const writer = async (ns: string) => {
      try {
        for (let i = 0; i < 100; i++) {
          state.set(ns, `key-${i}`, `val-${i}`);
          await tick();
        }
      } catch (e) {
        errors.push(e);
      }
    };
    const reader = async (ns: string) => {
      try {
        for (let i = 0; i < 100; i++) {
          state.get(ns, `key-${i}`);
          state.getAll(ns);
          await tick();
        }
      } catch (e) {
        errors.push(e);
      }
    };
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < 5; i++) tasks.push(writer(`ns-${i}`), reader(`ns-${i}`));
    await Promise.all(tasks);
    expect(errors).toEqual([]);
    for (let i = 0; i < 5; i++) expect(Object.keys(state.getAll(`ns-${i}`))).toHaveLength(100);
  });

  it("test_get_all_namespaces", () => {
    const state = new ToolContextState();
    state.set("ns1", "k", "v");
    state.set("ns2", "k", "v");
    expect(new Set(state.getAllNamespaces())).toEqual(new Set(["ns1", "ns2"]));
  });
});
