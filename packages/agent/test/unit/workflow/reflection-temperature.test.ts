// Ported from tests/unit/agent/test_reflection_temperature.py @ continuum 2.1.0 (fa2f7de)
// The critique call never hardcodes a temperature: it inherits the inner agent's, an explicit
// ReflectionConfig.reflectionTemperature wins, and an inherited null stays null (the provider omits
// it). Temperatures and drafts are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BaseAgent, ReflectionConfig } from "../../../src/index.js";
import { ReflectionAgent } from "../../../src/workflow/index.js";
import { text } from "./fake-runner.js";
import { chatOptions, llm } from "./iterative-fakes.js";

const temperature = fc.double({ min: 0, max: 2, noNaN: true });
const captured = async (ref: ReflectionAgent, draft: string) => {
  const client = llm("PASS");
  await ref.critique(draft, client);
  return chatOptions(client).config.temperature;
};

describe("TestReflectionCritiqueTemperature", () => {
  it("test_inherits_inner_agent_temperature", async () => {
    await fc.assert(
      fc.asyncProperty(temperature, text, async (t, draft) => {
        const ref = new ReflectionAgent({
          name: "reflector",
          agent: new BaseAgent({ name: "worker", temperature: t }),
        });
        expect(await captured(ref, draft)).toBe(t);
      }),
    );
  });

  it("test_explicit_override_wins", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(temperature, { nil: null }),
        temperature,
        async (inner, override) => {
          const ref = new ReflectionAgent({
            name: "reflector",
            agent: new BaseAgent({ name: "worker", temperature: inner }),
            reflectionConfig: new ReflectionConfig({ reflectionTemperature: override }),
          });
          expect(await captured(ref, "output")).toBe(override);
        },
      ),
    );
  });

  it("test_none_inner_temperature_is_omitted", async () => {
    // The omission itself is the provider's job; asserted there, not through a config dump.
    const ref = new ReflectionAgent({
      name: "reflector",
      agent: new BaseAgent({ name: "worker", temperature: null }),
    });
    expect(await captured(ref, "output")).toBeNull();
  });
});
