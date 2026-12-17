// TS-only: every name of the Python root `continuum.__all__` (spec 07 WP10) is exported by the umbrella.
// The names come from the real Python in test/fixtures/python-root-all.json (written from
// `continuum.__all__` at 2.1.0); when reference/ is checked out, the fixture is checked against it.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MemoryScope as AgentMemoryScopeSource } from "@shyftlabs/continuum-agent";
import { MemoryScope as MemoryScopeSource } from "@shyftlabs/continuum-memory";
import { afterEach, beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";
import type {
  MCPServerSseParams,
  MCPServerStdioParams,
  MCPServerStreamableHttpParams,
  ScopeDefinition,
  ToolFilter,
  ToolFilterCallable,
  ToolFilterContext,
  ToolFilterStatic,
} from "../../src/index.js";

const fixture = new URL("../fixtures/python-root-all.json", import.meta.url);
const PY_ALL = (JSON.parse(readFileSync(fixture, "utf8")) as { names: string[] }).names;
const PY_INIT = fileURLToPath(
  new URL("../../../../reference/continuum-python/src/continuum/__init__.py", import.meta.url),
);

/** The documented naming rule: functions snake_case -> camelCase; classes and dunders unchanged. */
function tsName(py: string): string {
  if (py.startsWith("__") || /^[A-Z]/.test(py)) return py;
  return py.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

// Type-only in TS (Python aliases / TypedDicts / Protocols), so they have no runtime value; their
// export is checked by the `import type` above, which fails to compile if one goes missing.
const TYPE_ONLY: ReadonlySet<string> = new Set([
  "MCPServerSseParams",
  "MCPServerStdioParams",
  "MCPServerStreamableHttpParams",
  "ScopeDefinition",
  "ToolFilter",
  "ToolFilterCallable",
  "ToolFilterContext",
  "ToolFilterStatic",
]);

// Python's optional Temporal block: these need the @temporalio/* peers, so they live only in
// `shyftlabs-continuum-ts/temporal` (spec 07 §4 decision 23).
const TEMPORAL_RUNTIME: ReadonlySet<string> = new Set([
  "TemporalClient",
  "WorkerManager",
  "HumanInLoopManager",
  "AgentWorkflow",
  "runAgentActivity",
  "getTemporalClient",
  "getWorkerManager",
]);

// The rest of the Python Temporal block: pure (zod only), from `@shyftlabs/continuum-temporal/types`.
const TEMPORAL_PURE = [
  "TemporalConfig",
  "AgentRegistry",
  "getAgentRegistry",
  "AgentStep",
  "ApprovalStep",
  "ParallelStep",
  "WorkflowInput",
  "WorkflowResult",
  "ApprovalRequest",
  "ApprovalDecision",
];

// Imported at the Python root but not listed in `__all__`; exported in TS (spec 07 §1.2).
const EVALUATION = [
  "CriterionScore",
  "EvalCase",
  "EvalResult",
  "EvalStatus",
  "EvaluatorAgent",
  "LangfuseDatasetClient",
  "createEvaluatorAgent",
];

const TEMPORALIO = ["activity", "client", "common", "worker", "workflow"].map(
  (m) => `@temporalio/${m}`,
);

/** Import `path` in a fresh module graph where every @temporalio package fails to load. */
async function importWithoutTemporalio(path: string): Promise<Record<string, unknown>> {
  vi.resetModules();
  for (const m of TEMPORALIO) {
    vi.doMock(m, () => {
      throw new Error(`Cannot find package '${m}'`);
    });
  }
  return import(path);
}

describe("umbrella exports", () => {
  let root: Record<string, unknown>;
  let temporal: Record<string, unknown>;
  // The first import transforms every package's src; slow on a cold, loaded host.
  beforeAll(async () => {
    root = await import("../../src/index.js");
    temporal = await import("../../src/temporal.js");
  }, 120_000);

  afterEach(() => {
    for (const m of TEMPORALIO) vi.doUnmock(m);
  });

  it("the fixture is the real Python root __all__", () => {
    expect(new Set(PY_ALL).size).toBe(PY_ALL.length);
    expect(PY_ALL).toContain("__version__");
    if (!existsSync(PY_INIT)) return; // reference/ is checked out only for the conformance jobs
    const block = /^__all__ = \[([\s\S]*?)^\]/m.exec(readFileSync(PY_INIT, "utf8"))?.[1] ?? "";
    const names = [...block.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]);
    expect(names).toEqual(PY_ALL);
  });

  it("every Python root name is exported from the root or, for Temporal runtime, ./temporal", () => {
    const missing = PY_ALL.map(tsName).filter((name) => {
      if (TYPE_ONLY.has(name)) return false;
      const mod = TEMPORAL_RUNTIME.has(name) ? temporal : root;
      return mod[name] === undefined;
    });
    expect(missing).toEqual([]);
  });

  it("the Temporal runtime names stay out of the root entry", () => {
    for (const name of TEMPORAL_RUNTIME) {
      expect(PY_ALL.map(tsName)).toContain(name);
      expect(root[name], name).toBeUndefined();
    }
  });

  it("the pure Temporal names are the same objects in both entries", () => {
    expect(TEMPORAL_PURE.length + TEMPORAL_RUNTIME.size).toBe(17);
    for (const name of TEMPORAL_PURE) {
      expect(root[name], name).toBe(temporal[name]);
    }
  });

  it("the type-only names are exported", () => {
    expectTypeOf<MCPServerSseParams>().not.toBeNever();
    expectTypeOf<MCPServerStdioParams>().not.toBeNever();
    expectTypeOf<MCPServerStreamableHttpParams>().not.toBeNever();
    expectTypeOf<ScopeDefinition>().not.toBeNever();
    expectTypeOf<ToolFilter>().not.toBeNever();
    expectTypeOf<ToolFilterCallable>().not.toBeNever();
    expectTypeOf<ToolFilterContext>().not.toBeNever();
    expectTypeOf<ToolFilterStatic>().not.toBeNever();
    expect([...TYPE_ONLY].every((n) => PY_ALL.includes(n))).toBe(true);
  });

  it("the evaluation names are exported", () => {
    for (const name of EVALUATION) expect(root[name], name).toBeDefined();
    for (const name of ["functionTool", "FunctionTool", "MCPServerFunction"]) {
      expect(root[name], name).toBeDefined();
    }
  });

  it("AgentMemoryScope is the agent MemoryScope; MemoryScope is the memory one", () => {
    expect(root.AgentMemoryScope).toBe(AgentMemoryScopeSource);
    expect(root.MemoryScope).toBe(MemoryScopeSource);
  });

  // Spec deviation: spec 07 WP10 asks for a child-process test; this in-process check (vi.doMock makes
  // every @temporalio/* import throw) catches the same static imports without building dist/.
  it("the root imports with no @temporalio/* installed", async () => {
    const mod = await importWithoutTemporalio("../../src/index.js");
    expect(mod.AgentRegistry).toBeDefined();
    expect(mod.BaseAgent).toBeDefined();
    // The mock bites: the runtime entry fails loudly without the peers.
    const err = await importWithoutTemporalio("../../src/temporal.js").catch((e: Error) => e);
    expect(String((err as Error).cause ?? err)).toMatch(/@temporalio/);
  }, 120_000);
});
