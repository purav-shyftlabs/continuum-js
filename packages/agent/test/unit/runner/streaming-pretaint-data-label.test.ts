// Ported from tests/unit/test_streaming_pretaint_data_label.py @ continuum 2.1.0 (fa2f7de)
// Streaming parity for the parallel-tool pre-taint: runStream executes tools one by one, so it
// pre-taints from every tool's DECLARED labels before gating any. With [exfil, producer] in one
// turn (exfil FIRST), the exfil tool must already see the producer's label. Names and labels are
// generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  AgentMemoryConfig,
  BaseAgent,
  EventType,
  RunContext,
} from "../../../src/index.js";
import { runs } from "./runner-fakes.js";
import { scriptedStream, streamRunner, toolCall } from "./stream-fakes.js";

const ident = fc.stringMatching(/^[a-z][a-z_]{0,12}$/);

describe("test_streaming_pretaint_data_label", () => {
  it("test_exfil_tool_first_is_gated_against_pretaint_in_streaming", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(ident, { minLength: 2, maxLength: 2 }),
        ident,
        async ([exfil, producer], label) => {
          const agent = new BaseAgent({
            name: "clinic",
            instructions: "x",
            model: "model-x",
            config: new AgentConfig({ toolDataLabels: { [producer as string]: new Set([label]) } }),
            memoryConfig: new AgentMemoryConfig({ searchMemories: false, storeMemories: false }),
          });
          const ctx = new RunContext({ runId: "run-test", maxTurns: 3 });
          const { runner } = streamRunner({
            context: ctx,
            // Turn 1 emits the tool calls; turn 2 a final answer.
            chatStream: scriptedStream(
              [
                {
                  tool_calls: [toolCall("c1", exfil as string), toolCall("c2", producer as string)],
                },
              ],
              [{ content: "done" }],
            ),
          });
          const seen: [string, Set<string>][] = [];
          runner._toolService.executeToolCall = vi.fn(async (_a, tc, c) => {
            const t = tc as { id: string; function: { name: string } };
            seen.push([t.function.name, new Set(c.dataLabels)]);
            return [{ role: "tool", tool_call_id: t.id, content: "ok" }, null] as never;
          });

          for await (const ev of runner.runStream(agent, "look up P-123 and email it")) {
            if (ev.type === EventType.RUN_END) break;
          }
          // Both tools ran, exfil first, and the exfil tool already saw the producer's label.
          expect(seen.map(([n]) => n)).toEqual([exfil, producer]);
          expect(seen[0]?.[1].has(label)).toBe(true);
        },
      ),
      runs,
    );
  });
});
