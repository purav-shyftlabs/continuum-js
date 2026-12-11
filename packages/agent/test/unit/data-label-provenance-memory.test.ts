// Ported from tests/unit/test_data_label_provenance.py @ continuum 2.1.0 (fa2f7de)
// Data-label PROVENANCE tainting, memory side: memory-scope and row provenance through
// MemoryService, the once-per-agent "provenance undeclared" warning, and the recall actions for
// labelled rows (fence / drop / block). Labels and row contents are generated.
import { AccessPolicy, PolicyStore } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentMemoryConfig,
  createRunContext,
  MemoryReviewRequiredError,
  MemoryService,
} from "../../src/index.js";
import { agentWith, ident, label, memoryClient, row, runs, warningsOf } from "./services-fakes.js";

const labels = fc.uniqueArray(label, { minLength: 1, maxLength: 3 });
const two = fc.uniqueArray(label, { minLength: 2, maxLength: 2 }) as fc.Arbitrary<[string, string]>;
const memService = (rows = [row(0)]) =>
  new MemoryService({ memoryClient: memoryClient("user", rows) });
const memAgent = (
  memory: ConstructorParameters<typeof AgentMemoryConfig>[0] = {},
  tool: Record<string, Set<string>> = {},
) => agentWith({ toolDataLabels: tool }, null, memory, "mem-prov-agent");
const userCtx = (seed: string[] = []) => createRunContext({ userId: "u1", dataLabels: seed });

describe("TestMemoryScopeProvenance", () => {
  it("test_config_field_defaults_empty", () => {
    expect(new AgentMemoryConfig().scopeDataLabels).toEqual({});
  });

  it("test_read_from_labeled_scope_taints_run", async () => {
    await fc.assert(
      fc.asyncProperty(labels, async (ls) => {
        const ctx = userCtx();
        await memService().retrieveMemories(
          memAgent({ scopeDataLabels: { user: new Set(ls) } }),
          "query",
          ctx,
        );
        expect(ctx.dataLabels).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  /** No data actually flowed out of the scope, so no taint. */
  it("test_no_results_does_not_taint", async () => {
    await fc.assert(
      fc.asyncProperty(labels, async (ls) => {
        const ctx = userCtx();
        await memService([]).retrieveMemories(
          memAgent({ scopeDataLabels: { user: new Set(ls) } }),
          "query",
          ctx,
        );
        expect(ctx.dataLabels.size).toBe(0);
      }),
      runs,
    );
  });

  it("test_undeclared_scope_does_not_taint", async () => {
    await fc.assert(
      fc.asyncProperty(labels, async (ls) => {
        const ctx = userCtx();
        await memService().retrieveMemories(
          memAgent({ scopeDataLabels: { agent: new Set(ls) } }),
          "query",
          ctx,
        );
        expect(ctx.dataLabels.size).toBe(0);
      }),
      runs,
    );
  });
});

/** Reading a row written by a tainted run re-taints the reading run (F6). */
describe("TestMemoryReadRetaintsFromRowProvenance", () => {
  const retaint = async (
    rows: ReturnType<typeof row>[],
    scope: Record<string, Set<string>> = {},
  ) => {
    const ctx = userCtx();
    await memService(rows).retrieveMemories(memAgent({ scopeDataLabels: scope }), "query", ctx);
    return ctx.dataLabels;
  };

  it("test_row_label_taints_the_reading_run", async () => {
    await fc.assert(
      fc.asyncProperty(labels, async (ls) => {
        expect(await retaint([row(0, ls)])).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  it("test_labels_from_several_rows_are_unioned", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(labels, { minLength: 1, maxLength: 4 }), async (sets) => {
        expect(await retaint(sets.map((s, i) => row(i, s)))).toEqual(new Set(sets.flat()));
      }),
      runs,
    );
  });

  it("test_unlabelled_rows_do_not_taint", async () => {
    expect((await retaint([row(0), row(1)])).size).toBe(0);
  });

  /** Both producers are additive. */
  it("test_row_provenance_composes_with_scope_labels", async () => {
    await fc.assert(
      fc.asyncProperty(two, async ([rowLabel, scopeLabel]) => {
        expect(await retaint([row(0, [rowLabel])], { user: new Set([scopeLabel]) })).toEqual(
          new Set([rowLabel, scopeLabel]),
        );
      }),
      runs,
    );
  });

  /** Row metadata is third-party data: a wrongly typed stamp must not take the run down. */
  it("test_malformed_provenance_is_ignored_not_fatal", async () => {
    const malformed = fc.oneof(
      label,
      fc.integer(),
      fc.dictionary(label, fc.integer()),
      fc.constant(null),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(malformed, { minLength: 1, maxLength: 3 }), async (stamps) => {
        expect((await retaint(stamps.map((s, i) => row(i, s)))).size).toBe(0);
      }),
      runs,
    );
  });

  it("test_non_string_members_are_skipped", async () => {
    await fc.assert(
      fc.asyncProperty(
        labels,
        fc.array(fc.oneof(fc.integer(), fc.boolean(), fc.constant(null))),
        async (ls, junk) => {
          expect(await retaint([row(0, [...junk, ...ls])])).toEqual(new Set(ls));
        },
      ),
      runs,
    );
  });

  it("test_empty_results_do_not_taint", async () => {
    expect((await retaint([])).size).toBe(0);
  });
});

/** The gate holds without the model's cooperation. */
describe("TestPoisonedMemoryIsDeniedAtTheAction", () => {
  const store = (l: string) => {
    const s = new PolicyStore();
    s.addPolicy(
      new AccessPolicy({
        name: "no-refunds-on-external-data",
        subjects: [l],
        resources: ["tool:issue_refund"],
        effect: "deny",
      }),
    );
    return s;
  };

  it("test_tool_denied_after_reading_a_poisoned_row", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const ctx = userCtx();
        await memService([row(0, [l])]).retrieveMemories(memAgent(), "query", ctx);
        expect(ctx.dataLabels.has(l)).toBe(true);
        const decision = store(l).check(
          ["refund-agent", ...[...ctx.dataLabels].sort()],
          "tool:issue_refund",
        );
        expect(decision.allowed).toBe(false);
        expect(decision.policyName).toBe("no-refunds-on-external-data");
      }),
      runs,
    );
  });

  /** No false positives: an untainted row must not gate anything. */
  it("test_clean_memory_leaves_the_tool_allowed", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const ctx = userCtx();
        await memService([row(0)]).retrieveMemories(memAgent(), "query", ctx);
        expect(
          store(l).check(["refund-agent", ...ctx.dataLabels], "tool:issue_refund").allowed,
        ).toBe(true);
      }),
      runs,
    );
  });
});

describe("TestUndeclaredProvenanceIsReported", () => {
  const LOGGER = "continuum.agent.services.memory_service";
  const retrieve = (agent = memAgent(), ctx = userCtx()) =>
    memService().retrieveMemories(agent, "query", ctx);

  it("test_warns_when_memory_is_on_and_nothing_is_declared", async () => {
    const warnings = warningsOf(LOGGER);
    await retrieve();
    expect(warnings().length).toBeGreaterThan(0);
  });

  it("test_warning_names_both_declaration_fields", async () => {
    const warnings = warningsOf(LOGGER);
    await retrieve();
    expect(warnings().join("\n")).toContain("tool_data_labels");
    expect(warnings().join("\n")).toContain("scope_data_labels");
  });

  /** A warning repeated every turn is one people filter out. */
  it("test_warns_only_once_per_agent", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (n) => {
        const warnings = warningsOf(LOGGER);
        const agent = memAgent();
        for (let i = 0; i < n; i++) await retrieve(agent);
        expect(warnings().filter((w) => w.includes("declares no data provenance"))).toHaveLength(1);
      }),
      runs,
    );
  });

  const silent = async (agent: ReturnType<typeof memAgent>, ctx = userCtx()) => {
    const warnings = warningsOf(LOGGER);
    await retrieve(agent, ctx);
    expect(warnings().filter((w) => w.includes("declares no data provenance"))).toEqual([]);
  };

  it("test_silent_when_tool_provenance_is_declared", async () => {
    await fc.assert(
      fc.asyncProperty(ident, labels, (t, ls) => silent(memAgent({}, { [t]: new Set(ls) }))),
      runs,
    );
  });

  it("test_silent_when_scope_provenance_is_declared", async () => {
    await fc.assert(
      fc.asyncProperty(labels, (ls) =>
        silent(memAgent({ scopeDataLabels: { user: new Set(ls) } })),
      ),
      runs,
    );
  });

  /** Run-level seeding is invisible in the agent config; a tainted run proves the mechanism live. */
  it("test_silent_when_the_run_is_already_tainted", async () => {
    await fc.assert(
      fc.asyncProperty(labels, (ls) => silent(memAgent(), userCtx(ls))),
      runs,
    );
  });

  it("test_silent_when_memory_is_off_entirely", async () => {
    await silent(memAgent({ searchMemories: false, storeMemories: false }));
  });

  /** Writes are stamped too, so a store-only agent has the same gap. */
  it("test_store_only_agent_is_still_warned", async () => {
    const warnings = warningsOf(LOGGER);
    await memService().storeMemories(
      memAgent({ searchMemories: false, storeMemories: true }),
      [{ role: "user", content: "x" }],
      userCtx(),
    );
    expect(warnings().length).toBeGreaterThan(0);
  });
});

/** One clean row and one carrying provenance `l`. */
const mixed = (l: string) => [row(0), row(1, [l])];
const recallAgent = (action?: "fence" | "drop" | "block") =>
  agentWith({}, null, action ? { onLabeledRecall: action } : {}, "recall-agent");

describe("TestRecallActionDefault", () => {
  /** Changing what an existing deployment does on upgrade is not a security improvement. */
  it("test_default_is_fence", () => {
    expect(new AgentMemoryConfig().onLabeledRecall).toBe("fence");
  });
});

describe("TestFenceKeepsEverything", () => {
  it("test_labelled_row_is_returned_and_taints", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const ctx = userCtx();
        const out = await memService(mixed(l)).retrieveMemories(recallAgent("fence"), "q", ctx);
        expect(out).toHaveLength(2);
        expect(ctx.dataLabels.has(l)).toBe(true);
      }),
      runs,
    );
  });
});

describe("TestDropRemovesLabelledRows", () => {
  it("test_labelled_row_never_reaches_the_prompt", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const out = await memService(mixed(l)).retrieveMemories(
          recallAgent("drop"),
          "q",
          userCtx(),
        );
        expect(out.map((m) => m.memory)).toEqual(["fact-0"]);
      }),
      runs,
    );
  });

  /** The row never entered the prompt, so it must not taint the turn. */
  it("test_dropped_rows_do_not_taint", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const ctx = userCtx();
        await memService(mixed(l)).retrieveMemories(recallAgent("drop"), "q", ctx);
        expect(ctx.dataLabels.size).toBe(0);
      }),
      runs,
    );
  });

  it("test_clean_store_is_unaffected", async () => {
    expect(await memService().retrieveMemories(recallAgent("drop"), "q", userCtx())).toHaveLength(
      1,
    );
  });
});

describe("TestBlockStopsTheTurn", () => {
  it("test_raises_review_required", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        await expect(
          memService(mixed(l)).retrieveMemories(recallAgent("block"), "q", userCtx()),
        ).rejects.toThrow(MemoryReviewRequiredError);
      }),
      runs,
    );
  });

  /** Blocking without naming the rows to review is an outage, not a workflow. */
  it("test_error_names_the_rows_to_review", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const e = await memService(mixed(l))
          .retrieveMemories(recallAgent("block"), "q", userCtx())
          .catch((x: unknown) => x);
        expect(e).toBeInstanceOf(MemoryReviewRequiredError);
        expect((e as MemoryReviewRequiredError).memoryIds).toEqual(["row-1"]);
        expect((e as MemoryReviewRequiredError).labels).toEqual([l]);
      }),
      runs,
    );
  });

  /** A false stop trains people to ignore it. */
  it("test_clean_store_does_not_block", async () => {
    expect(await memService().retrieveMemories(recallAgent("block"), "q", userCtx())).toHaveLength(
      1,
    );
  });

  /** Every other failure degrades to []; a review demand must not. */
  it("test_not_swallowed_by_the_best_effort_handler", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        await expect(
          memService(mixed(l)).retrieveMemories(recallAgent("block"), "q", userCtx()),
        ).rejects.toBeInstanceOf(MemoryReviewRequiredError);
      }),
      runs,
    );
  });
});
