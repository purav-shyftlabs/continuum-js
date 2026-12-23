// TS-only: nodeBuiltin loads a Node built-in through process.getBuiltinModule, and throws a clear
// error where the runtime has none (a browser, or an edge runtime whose getBuiltinModule throws).
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeBuiltin } from "../../src/utils/node-builtin.js";

describe("nodeBuiltin (TS-only)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns the built-in module on Node", () => {
    const path = nodeBuiltin<typeof import("node:path")>("node:path");
    expect(path.join("a", "b")).toBe(`a${path.sep}b`);
  });

  it("throws where the runtime has no such module", () => {
    expect(() => nodeBuiltin("node:not-a-module")).toThrow(/not available/);
    vi.stubGlobal("process", undefined);
    expect(() => nodeBuiltin("node:fs")).toThrow(/node:fs is not available in this runtime/);
  });
});
