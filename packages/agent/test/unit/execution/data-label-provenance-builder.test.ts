// Ported from tests/unit/test_data_label_provenance.py @ continuum 2.1.0 (fa2f7de)
// The write half of memory provenance (MemoryClient.add stamps the run's live labels, sorted, on the
// row, taking them from the ambient run policy when not passed) and the review demand surviving
// prepareMessages' best-effort memory handler. Labels and caller metadata are generated.
import { compareCodePoints, PolicyStore, useActivePolicy } from "@shyftlabs/continuum-core";
import { MemoryAddResult, MemoryClient, MemoryConfig } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { MessageBuilder } from "../../../src/execution/message-builder.js";
import {
  AgentConfig,
  AgentMemoryConfig,
  BaseAgent,
  MemoryReviewRequiredError,
  RunContext,
} from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { runs } from "./fakes.js";

const PROVENANCE_KEY = "_data_labels";
const label = fc.stringMatching(/^[a-z][a-z0-9-]{0,9}$/);
const labels = fc.uniqueArray(label, { minLength: 1, maxLength: 4 });

/** A real MemoryClient over a mock provider, memory enabled. */
function client() {
  const provider = {
    isInitialized: true,
    providerName: "mock",
    add: vi.fn(async () => new MemoryAddResult({ message: "Added", results: [] })),
  };
  const c = new MemoryClient({
    config: new MemoryConfig({ enabled: true }),
    provider: provider as never,
  });
  /** The metadata of the last provider write. */
  const meta = () =>
    ((provider.add.mock.calls.at(-1) as unknown[] | undefined)?.at(-1) as Record<string, unknown>)
      ?.metadata as Record<string, unknown> | null | undefined;
  return { c, meta };
}

const sorted = (l: string[]) => [...l].sort(compareCodePoints);

describe("TestMemoryWriteStampsProvenance", () => {
  it("test_explicit_labels_are_stamped_on_the_row", async () => {
    await fc.assert(
      fc.asyncProperty(label, async (l) => {
        const { c, meta } = client();
        await c.add("a fact", { userId: "u1", dataLabels: new Set([l]) });
        expect(meta()?.[PROVENANCE_KEY]).toEqual([l]);
      }),
      runs,
    );
  });

  it("test_labels_are_stored_sorted_and_json_serialisable", async () => {
    await fc.assert(
      fc.asyncProperty(labels, async (l) => {
        const { c, meta } = client();
        await c.add("a fact", { userId: "u1", dataLabels: new Set(l) });
        const stamped = meta()?.[PROVENANCE_KEY];
        expect(stamped).toEqual(sorted(l));
        expect(JSON.parse(JSON.stringify(stamped))).toEqual(stamped);
      }),
      runs,
    );
  });

  it("test_untainted_run_adds_no_provenance_key", async () => {
    const { c, meta } = client();
    await c.add("a fact", { userId: "u1" });
    expect(PROVENANCE_KEY in (meta() ?? {})).toBe(false);
  });

  it("test_caller_metadata_is_preserved", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z0-9-]{1,12}$/), labels, async (sid, l) => {
        const { c, meta } = client();
        await c.add("a fact", {
          userId: "u1",
          metadata: { session_id: sid },
          dataLabels: new Set(l),
        });
        expect(meta()?.session_id).toBe(sid);
        expect(meta()?.[PROVENANCE_KEY]).toEqual(sorted(l));
      }),
      runs,
    );
  });

  it("test_caller_metadata_dict_is_not_mutated", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z0-9-]{1,12}$/), labels, async (sid, l) => {
        const { c } = client();
        const callerMeta = { session_id: sid };
        await c.add("a fact", { userId: "u1", metadata: callerMeta, dataLabels: new Set(l) });
        expect(callerMeta).toEqual({ session_id: sid });
      }),
      runs,
    );
  });

  it("test_ambient_run_labels_are_stamped_without_explicit_argument", async () => {
    await fc.assert(
      fc.asyncProperty(labels, async (l) => {
        const { c, meta } = client();
        const ctx = new RunContext({ runId: "r1" });
        ctx.taint(...l);
        await useActivePolicy(new PolicyStore(), "agent-x", ctx, () =>
          c.add("a fact", { userId: "u1" }),
        );
        expect(meta()?.[PROVENANCE_KEY]).toEqual(sorted(l));
      }),
      runs,
    );
  });

  it("test_stamped_even_when_no_policy_store_is_configured", async () => {
    const { c, meta } = client();
    const ctx = new RunContext({ runId: "r1" });
    ctx.taint("external");
    // The runner publishes the ambient context with no store when the agent has none.
    await useActivePolicy(null as unknown as PolicyStore, "agent-x", ctx, () =>
      c.add("a fact", { userId: "u1" }),
    );
    expect(meta()?.[PROVENANCE_KEY]).toEqual(["external"]);
  });

  it("test_taint_added_mid_run_is_reflected", async () => {
    const { c, meta } = client();
    const ctx = new RunContext({ runId: "r1" });
    await useActivePolicy(new PolicyStore(), "agent-x", ctx, () => {
      ctx.taint("external"); // after the publish
      return c.add("a fact", { userId: "u1" });
    });
    expect(meta()?.[PROVENANCE_KEY]).toEqual(["external"]);
  });
});

describe("TestBlockReachesTheCaller", () => {
  it("test_propagates_out_of_prepare_messages", async () => {
    const memoryService = {
      retrieveMemories: vi.fn(async () => {
        throw new MemoryReviewRequiredError({ memoryIds: ["row-1"], labels: ["external"] });
      }),
    };
    const sessionService = { getConversationHistory: vi.fn(async () => []) };
    const builder = new MessageBuilder({ memoryService, sessionService });
    const agent = new BaseAgent({
      name: "prov-agent",
      instructions: "test",
      config: new AgentConfig(),
      memoryConfig: new AgentMemoryConfig({ onLabeledRecall: "block" }),
    });
    agent.memoryConfig.searchMemories = true;
    await expect(
      builder.prepareMessages(agent, "hello", createRunContext({ userId: "u1" })),
    ).rejects.toBeInstanceOf(MemoryReviewRequiredError);
  });
});
