// Ported from tests/unit/test_embedder_model_normalization.py @ continuum 2.1.0 (fa2f7de)
// Embedder model-name normalization: with EMBEDDER_API_BASE set (gateway) the model carries the
// "openai/" namespace; without it (direct OpenAI) the prefix is stripped. Either stored form works in
// both modes. Model ids and gateway URLs are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryConfig } from "../../src/index.js";
import { runs } from "./client-helpers.js";

const bare = fc.stringMatching(/^text-embedding-[a-z0-9-]{1,12}$/);
const gateway = fc.webUrl();

function embedderModel(apiBase: string | null, model: string): [unknown, unknown] {
  const cfg = new MemoryConfig({
    embedder_provider: "openai",
    embedder_model: model,
    embedder_api_base: apiBase,
  });
  const [provider, conf] = cfg._build_embedder_config();
  expect(provider).toBe("openai");
  return [conf.model, conf.openai_base_url];
}

describe("test_embedder_model_normalization", () => {
  // Python parametrizes over the two stored forms; the model id itself is generated here.
  for (const [stored, prefixed] of [
    ["text-embedding-3-small", false],
    ["openai/text-embedding-3-small", true],
  ] as const) {
    it(`test_direct_uses_bare_model_and_no_base[${stored}]`, () => {
      fc.assert(
        fc.property(bare, (model) => {
          const [m, base] = embedderModel(null, prefixed ? `openai/${model}` : model);
          expect(m).toBe(model);
          expect(base).toBeUndefined();
        }),
        runs,
      );
    });

    it(`test_gateway_uses_prefixed_model_and_sets_base[${stored}]`, () => {
      fc.assert(
        fc.property(bare, gateway, (model, url) => {
          const [m, base] = embedderModel(url, prefixed ? `openai/${model}` : model);
          expect(m).toBe(`openai/${model}`);
          expect(base).toBe(url);
        }),
        runs,
      );
    });
  }

  it("test_single_fixed_model_works_in_both_modes", () => {
    fc.assert(
      fc.property(bare, gateway, (fixed, url) => {
        expect(embedderModel(null, fixed)[0]).toBe(fixed);
        expect(embedderModel(url, fixed)[0]).toBe(`openai/${fixed}`);
      }),
      runs,
    );
  });

  it("test_non_default_model_is_namespaced_for_gateway", () => {
    fc.assert(
      fc.property(bare, gateway, (model, url) => {
        fc.pre(model !== "text-embedding-3-small");
        expect(embedderModel(url, model)).toEqual([`openai/${model}`, url]);
      }),
      runs,
    );
  });
});
