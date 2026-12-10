// Ported from tests/unit/test_data_label_namespaced_tools.py @ continuum 2.1.0 (fa2f7de)
// Provenance labels survive tool namespacing: `AgentConfig.toolDataLabels` resolves a call by its
// exact (namespaced) key first, then by the raw tool name after the last `__`. Only a whole trailing
// segment matches. Unmatched and ambiguous declarations are reported once per agent. Server names,
// tool names and labels are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createRunContext, ToolService } from "../../src/index.js";
import {
  agentWith,
  fakeExecutor,
  ident,
  label,
  runs,
  toolCall,
  warningsOf,
} from "./services-fakes.js";

const LOGGER = "continuum.agent.services.tool_service";
const ns = (server: string, tool: string) => `${server}__${tool}`;
const agent = (labels: Record<string, string[]>, registry: string[]) =>
  agentWith(
    { toolDataLabels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, new Set(v)])) },
    fakeExecutor(registry),
  );
const distinct = (n: number) => fc.uniqueArray(ident, { minLength: n, maxLength: n });

describe("TestRawNameStillTaints", () => {
  it("test_single_call", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(2), label, async ([server, tool], l) => {
        const name = ns(server as string, tool as string);
        const ctx = createRunContext();
        await new ToolService().executeToolCall(
          agent({ [tool as string]: [l] }, [name]),
          toolCall(name),
          ctx,
        );
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });

  /** The pre-taint path, which the batch case depends on. */
  it("test_batch_pre_taint", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(3), label, async ([server, tool, other], l) => {
        const [a, b] = [
          ns(server as string, tool as string),
          ns(server as string, other as string),
        ];
        const ctx = createRunContext();
        await new ToolService().executeToolsBatch(
          agent({ [tool as string]: [l] }, [a, b]),
          [toolCall(a, "a"), toolCall(b, "b")],
          ctx,
        );
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });

  /** A raw-name declaration keeps working whatever the server is (re)named. */
  it("test_survives_a_server_rename", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(2), label, async ([server, tool], l) => {
        const name = ns(`${server}-prod`, tool as string);
        const ctx = createRunContext();
        await new ToolService().executeToolCall(
          agent({ [tool as string]: [l] }, [name]),
          toolCall(name),
          ctx,
        );
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });
});

describe("TestNamespacedNameAlsoWorks", () => {
  it("test_exact_namespaced_key", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(2), label, async ([server, tool], l) => {
        const name = ns(server as string, tool as string);
        const ctx = createRunContext();
        await new ToolService().executeToolCall(
          agent({ [name]: [l] }, [name]),
          toolCall(name),
          ctx,
        );
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });

  /** Precision must be available when two servers share a tool name. */
  it("test_namespaced_wins_over_raw", async () => {
    await fc.assert(
      fc.asyncProperty(
        distinct(2),
        fc.uniqueArray(label, { minLength: 2, maxLength: 2 }),
        async ([server, tool], [rawLabel, nsLabel]) => {
          const name = ns(server as string, tool as string);
          const ctx = createRunContext();
          await new ToolService().executeToolCall(
            agent({ [tool as string]: [rawLabel as string], [name]: [nsLabel as string] }, [name]),
            toolCall(name),
            ctx,
          );
          expect([...ctx.dataLabels]).toEqual([nsLabel]);
        },
      ),
      runs,
    );
  });

  /** namespace_tools=False leaves registry keys raw. */
  it("test_an_unnamespaced_registry_still_works", async () => {
    await fc.assert(
      fc.asyncProperty(ident, label, async (tool, l) => {
        const ctx = createRunContext();
        await new ToolService().executeToolCall(
          agent({ [tool]: [l] }, [tool]),
          toolCall(tool),
          ctx,
        );
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });
});

describe("TestUndeclaredToolsAreUnaffected", () => {
  it("test_a_tool_with_no_label_does_not_taint", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(3), label, async ([server, declared, called], l) => {
        const name = ns(server as string, called as string);
        const ctx = createRunContext();
        await new ToolService().executeToolCall(
          agent({ [declared as string]: [l] }, [name]),
          toolCall(name),
          ctx,
        );
        expect(ctx.dataLabels.size).toBe(0);
      }),
      runs,
    );
  });

  /** `__` is the separator, so only a whole trailing segment counts. */
  it("test_a_suffix_match_is_not_enough", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(2), ident, label, async ([server, tool], prefix, l) => {
        const name = ns(server as string, `${prefix}_${tool}`);
        const ctx = createRunContext();
        await new ToolService().executeToolCall(
          agent({ [tool as string]: [l] }, [name]),
          toolCall(name),
          ctx,
        );
        expect(ctx.dataLabels.size).toBe(0);
      }),
      runs,
    );
  });
});

/** A label naming no tool protects nothing, and says nothing. */
describe("TestUnmatchedEntriesAreReported", () => {
  it("test_a_name_matching_nothing_warns", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(3), label, async ([server, tool, typo], l) => {
        const name = ns(server as string, tool as string);
        const warnings = warningsOf(LOGGER);
        await new ToolService().executeToolsBatch(
          agent({ [typo as string]: [l] }, [name]),
          [toolCall(name)],
          createRunContext(),
        );
        expect(warnings().some((w) => w.includes(`'${typo}'`) && w.includes(name))).toBe(true);
      }),
      runs,
    );
  });

  it("test_a_matching_name_is_silent", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(2), label, async ([server, tool], l) => {
        const name = ns(server as string, tool as string);
        const warnings = warningsOf(LOGGER);
        await new ToolService().executeToolsBatch(
          agent({ [tool as string]: [l] }, [name]),
          [toolCall(name)],
          createRunContext(),
        );
        expect(warnings()).toEqual([]);
      }),
      runs,
    );
  });

  it("test_reported_once_not_every_batch", async () => {
    await fc.assert(
      fc.asyncProperty(
        distinct(3),
        label,
        fc.integer({ min: 1, max: 4 }),
        async ([server, tool, typo], l, n) => {
          const name = ns(server as string, tool as string);
          const a = agent({ [typo as string]: [l] }, [name]);
          const svc = new ToolService();
          await svc.executeToolsBatch(a, [toolCall(name)], createRunContext());
          const warnings = warningsOf(LOGGER);
          for (let i = 0; i < n; i++)
            await svc.executeToolsBatch(a, [toolCall(name)], createRunContext());
          expect(warnings()).toEqual([]);
        },
      ),
      runs,
    );
  });
});

/** One raw name, two servers: taint both, but say so. */
describe("TestAmbiguousRawNamesAreReported", () => {
  it("test_warns_naming_both_matches", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(3), label, async ([s1, s2, tool], l) => {
        const [a, b] = [ns(s1 as string, tool as string), ns(s2 as string, tool as string)];
        const warnings = warningsOf(LOGGER);
        await new ToolService().executeToolsBatch(
          agent({ [tool as string]: [l] }, [a, b]),
          [toolCall(a)],
          createRunContext(),
        );
        const warning = warnings().find((w) => w.includes(`'${tool}'`)) ?? "";
        expect(warning).toContain(`['${[a, b].sort().join("', '")}']`);
      }),
      runs,
    );
  });

  it("test_still_taints_rather_than_giving_up", async () => {
    await fc.assert(
      fc.asyncProperty(distinct(3), label, async ([s1, s2, tool], l) => {
        const [a, b] = [ns(s1 as string, tool as string), ns(s2 as string, tool as string)];
        const ctx = createRunContext();
        await new ToolService().executeToolCall(
          agent({ [tool as string]: [l] }, [a, b]),
          toolCall(a),
          ctx,
        );
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });
});
