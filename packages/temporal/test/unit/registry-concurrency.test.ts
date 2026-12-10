// Ported from tests/unit/test_issue04_temporal_eval.py @ continuum 2.1.0 (fa2f7de)
// Python races two threads; JS has one event loop, so two async tasks interleave at every await
// (spec 07 §4 item 15). BaseAgent is the structural stand-in until 01-WP2.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentRegistry, type BaseAgent } from "../../src/types/index.js";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("test_issue04_temporal_eval", () => {
  describe("TestRegistryThreadSafety", () => {
    it("test_concurrent_register_and_get", async () => {
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 1, max: 50 }), fc.nat(5), async (n, readerDelay) => {
          const registry = new AgentRegistry();
          const errors: unknown[] = [];

          const registerAgents = async (): Promise<void> => {
            try {
              for (let i = 0; i < n; i++) {
                const agent: BaseAgent = { name: `agent-${i}` };
                registry.register(agent);
                await tick();
              }
            } catch (e) {
              errors.push(e);
            }
          };

          const readAgents = async (): Promise<void> => {
            try {
              for (let i = 0; i < readerDelay; i++) await tick();
              for (let i = 0; i < n; i++) {
                registry.listAgents();
                try {
                  registry.get("agent-0");
                } catch {
                  // May not be registered yet
                }
                await tick();
              }
            } catch (e) {
              errors.push(e);
            }
          };

          await Promise.all([registerAgents(), readAgents()]);

          expect(errors).toEqual([]);
          expect(registry.listAgents()).toEqual(Array.from({ length: n }, (_, i) => `agent-${i}`));
        }),
        { numRuns: 20 },
      );
    });
  });
});
