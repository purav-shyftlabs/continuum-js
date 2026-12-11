// Ported from tests/e2e/test_decision_trace_fork.py @ continuum 2.1.0 (fa2f7de)
//
// Fork + diff with a real LLM and the real Redis trace store: run with checkpoints, fork the first
// step with an instruction override, diff the two persisted runs. Nothing is faked.
import { diffTraces, getTraceStore } from "@shyftlabs/continuum-trace";
import { describe, expect, it } from "vitest";
import { AgentConfig, AgentRunner, BaseAgent, createRunContext } from "../../src/index.js";
import { live, noMemory, traceCheckpointEnabled } from "./live.js";

type Dict = Record<string, unknown>;

describe("TestForkE2E", () => {
  it(
    "test_fork_with_override_changes_outcome",
    live(async () => {
      traceCheckpointEnabled();
      const agent = new BaseAgent({
        name: "fork-e2e-agent",
        instructions: "You are a helpful assistant. Be extremely concise.",
        memoryConfig: noMemory(),
        config: new AgentConfig({ logToSession: false }),
      });
      const runner = new AgentRunner();
      runner.registerAgent(agent);

      const original = await runner.run(agent, "Reply with one word: hello.", {
        context: createRunContext({ runId: "e2e-fork-parent" }),
      });
      expect(original.decisionTrace).not.toBeNull();
      const firstStep = ((original.decisionTrace as Dict).steps as Dict[])[0]?.step_id as string;

      const forked = await runner.fork("e2e-fork-parent", firstStep, {
        override: { system: "You are a pirate. Reply in one word of pirate speak." },
        agent,
      });
      const ft = forked.decisionTrace as Dict;
      expect(ft).not.toBeNull();
      expect(ft.parent_run_id).toBe("e2e-fork-parent");
      expect(ft.forked_from_step).toBe(firstStep);

      const store = getTraceStore();
      const a = await store.get("e2e-fork-parent");
      const b = await store.get(ft.run_id as string);
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      if (!a || !b) return;
      const d = diffTraces(a, b);
      expect(d.final_response.before).toBe(original.content);
      expect(d.final_response.after).toBe(forked.content);

      await store.delete("e2e-fork-parent");
      await store.delete(ft.run_id as string);
    }),
  );
});
