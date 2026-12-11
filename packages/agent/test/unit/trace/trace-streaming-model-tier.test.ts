// Ported from tests/unit/agent/trace/test_trace_streaming_model_tier.py @ continuum 2.1.0 (fa2f7de)
// The smart-layer (model_tier) streaming router path captures a decision trace too: a ROUTING step
// and an LLM step, each with a checkpoint (forkable), streamed live as DECISION_STEP events and
// persisted. Python stubs stream_model_tier_turn; here the real facade runs on a fake LLM client
// (classifier answer and streamed answer generated).
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { getTraceStore, StepKind } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  AgentMemoryConfig,
  EventType,
  RouterAgent,
  RouterConfig,
} from "../../../src/index.js";
import { makeRunner, runs } from "../runner/runner-fakes.js";

afterEach(() => getTraceStore.cacheClear());

const answer = fc.stringMatching(/^[A-Z][a-z]{1,12}\.$/);
const tier = fc.constantFrom("nano", "fast", "balanced", "reasoning");

describe("test_trace_streaming_model_tier", () => {
  it("test_model_tier_streaming_captures_trace", async () => {
    overrideSettings({
      smartLayerEnabled: true,
      smartGatewayUrl: "",
      decisionTraceEnabled: true,
      decisionTraceDetail: "full",
      decisionTraceStore: "memory",
      decisionTraceCheckpoint: true,
    });
    getTraceStore.cacheClear();
    await fc.assert(
      fc.asyncProperty(answer, tier, async (text, chosen) => {
        const memoryConfig = new AgentMemoryConfig({ searchMemories: false, storeMemories: false });
        const config = new AgentConfig({ logToSession: false, sessionHistoryTurns: 0 });
        const router = new RouterAgent({
          name: "tier-router",
          instructions: "Answer.",
          memoryConfig,
          config,
          routerConfig: new RouterConfig({ routingStrategy: "model_tier" }),
        });
        const llm = {
          chat: vi.fn(async () => ({ content: `{"tier": "${chosen}"}`, tool_calls: null })),
          chatStream: vi.fn(async function* () {
            yield { content: text };
          }),
        };
        const runner = makeRunner({ llmClient: llm as never });

        let runId: string | null = null;
        let routedTier: unknown;
        const decisionEvents: Record<string, unknown>[] = [];
        for await (const ev of runner.runStream(router, "Capital of France?")) {
          runId = ev.runId;
          if (ev.type === EventType.ROUTING) routedTier = ev.data.tier;
          if (ev.type === EventType.DECISION_STEP) decisionEvents.push(ev.data);
          if (ev.type === EventType.RUN_END) break;
        }
        expect(runId).not.toBeNull();

        // The routing + answer steps are streamed live as DECISION_STEP events.
        const liveKinds = decisionEvents.map((d) => d.kind);
        expect(liveKinds).toEqual(["routing", "llm_call"]);

        const trace = await getTraceStore().get(runId as string);
        expect(trace, "model_tier streaming run persisted no trace").not.toBeNull();
        const kinds = trace?.steps.map((s) => s.kind) ?? [];
        expect(kinds).toContain(StepKind.ROUTING);
        expect(kinds).toContain(StepKind.LLM_CALL);
        // Both carry the checkpoint that makes the run forkable.
        const routing = trace?.steps.find((s) => s.kind === StepKind.ROUTING);
        expect(routing?.messagesSnapshot?.length).toBeGreaterThan(0);
        expect((routing?.decision as Record<string, unknown> | undefined)?.tier).toBe(routedTier);
        await getTraceStore().delete(runId as string);
      }),
      runs,
    );
  });
});
