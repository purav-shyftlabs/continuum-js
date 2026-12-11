// Ported from tests/unit/agent/test_smart_layer.py @ continuum 2.1.0 (fa2f7de)
// Smart-layer (model_tier) helpers: parsing, heuristics, model resolution and the classifier modes.
// Inputs are generated (fast-check); expectations follow the Python rules in spec 02 §3.4.
import { pyStrip } from "@shyftlabs/continuum-core";
import { LLMResponse } from "@shyftlabs/continuum-llm";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouterConfig } from "../../src/config-workflow.js";
import {
  classifyProductTier,
  DEFAULT_HF_ROUTER_API_BASE,
  DEFAULT_HF_TIER_CLASSIFIER_MODEL,
  type SmartLayerLlmClient,
} from "../../src/smart-layer/classifier.js";
import { TierClassifierError } from "../../src/smart-layer/errors.js";
import { heuristicTier } from "../../src/smart-layer/heuristics.js";
import {
  parseClassifierJson,
  parseClassifierTierStrict,
} from "../../src/smart-layer/json-parse.js";
import { resolveModelForTier } from "../../src/smart-layer/resolve.js";
import { PRODUCT_TIERS, type ProductTier } from "../../src/smart-layer/types.js";

// monkeypatch.setattr("...classifier.heuristic_tier", lambda _: None)
const h = vi.hoisted(() => ({ off: false }));
vi.mock("../../src/smart-layer/heuristics.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/smart-layer/heuristics.js")>();
  return { heuristicTier: (s: string) => (h.off ? null : mod.heuristicTier(s)) };
});
afterEach(() => {
  h.off = false;
});

const run = (p: fc.IProperty<unknown[]>): void => {
  fc.assert(p, { numRuns: 30 });
};
const tier = fc.constantFrom(...PRODUCT_TIERS);
const word = fc.stringMatching(/^[a-z]{1,8}$/);
const ws = fc.constantFrom(" ", "\t", "\n", "　", "\x1c", "");
const LONG = "longer message without heuristic match ".repeat(5);
const modelId = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9/:._-]{0,20}$/);

type Chat = SmartLayerLlmClient["chat"];
const reply = (content: string | null) => LLMResponse.parse({ model: "m", content });
const fakeLlm = (impl?: Chat) => {
  const chat = vi.fn<Chat>(impl ?? (async () => reply('{"tier": "balanced"}')));
  return { client: { chat } as SmartLayerLlmClient, chat };
};
const configOf = (chat: ReturnType<typeof fakeLlm>["chat"]) =>
  chat.mock.calls[0]?.[1]?.config ?? null;

describe("TestJsonParse", () => {
  it("test_strict_tier", () => {
    run(
      fc.property(tier, ws, ws, (t, a, b) => {
        expect(parseClassifierJson(`${a}{"tier": "${a}${t.toUpperCase()}${b}"}${b}`)).toBe(t);
      }),
    );
  });

  it("test_legacy_complexity", () => {
    run(
      fc.property(fc.constantFrom("simple", "complex"), ws, (cx, pad) => {
        const want = cx === "simple" ? "fast" : "balanced";
        expect(parseClassifierJson(`{"complexity": "${pad}${cx.toUpperCase()}"}`)).toBe(want);
        // The same rule through the regex salvage path (not valid JSON).
        expect(parseClassifierJson(`x {"complexity" : "${cx}"`)).toBe(want);
      }),
    );
  });

  it("test_regex_tier", () => {
    run(
      fc.property(tier, word, word, (t, pre, post) => {
        expect(parseClassifierJson(`${pre} {"TIER" :\t"${t}"} ${post}`)).toBe(t);
      }),
    );
  });

  it("test_fallback_balanced", () => {
    // No tier name as a whole word and no tier/complexity key: balanced.
    const noTier = fc
      .string()
      .filter((s) => !/tier|complexity|nano|fast|balanced|specialist|frontier/i.test(s));
    run(
      fc.property(noTier, (s) => {
        expect(parseClassifierJson(s)).toBe("balanced");
      }),
    );
    expect(parseClassifierJson("")).toBe("balanced");
    expect(parseClassifierJson(null)).toBe("balanced");
    // Whole-word salvage: "nanoseconds" is not "nano"; "nano-scale" is.
    expect(parseClassifierJson("nanoseconds")).toBe("balanced");
    expect(parseClassifierJson("nano-scale")).toBe("nano");
  });
});

describe("TestParseClassifierTierStrict", () => {
  it("test_explicit_balanced_ok", () => {
    run(
      fc.property(tier, (t) => {
        expect(parseClassifierTierStrict(`{"tier": "${t}"}`)).toBe(t);
      }),
    );
  });

  it("test_empty_raises", () => {
    run(
      fc.property(fc.array(ws), (parts) => {
        expect(() => parseClassifierTierStrict(parts.join(""))).toThrow(
          new TierClassifierError("Tier classifier returned empty content"),
        );
      }),
    );
  });

  it("test_garbage_raises", () => {
    expect(() => parseClassifierTierStrict("no tier here at all")).toThrow(/valid tier/);
    // The snippet is repr() of the first 400 code points of the stripped text.
    const long = `${"😀".repeat(450)}'`;
    let err: unknown;
    try {
      parseClassifierTierStrict(` ${long} `);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TierClassifierError);
    expect((err as Error).name).toBe("TierClassifierError");
    expect((err as Error).message).toBe(
      `Tier classifier output did not contain a valid tier (snippet): '${"😀".repeat(400)}'`,
    );
  });
});

describe("TestHeuristics", () => {
  it("test_specialist_keyword", () => {
    const key = fc.constantFrom("debug", "stack trace", "refactor", "typescript", "compiler error");
    run(
      fc.property(fc.array(word, { maxLength: 8 }), key, (ws_, kw) => {
        const words = ws_.filter((w) => !/prov|np|research|novel|optim|measure|undecid/.test(w));
        expect(heuristicTier([...words, kw.toUpperCase()].join(" "))).toBe("specialist");
      }),
    );
  });

  it("test_frontier_keyword", () => {
    run(
      fc.property(word, (w) => {
        // Frontier keys are checked before specialist keys.
        expect(heuristicTier(`please debug a formal proof that ${w} is np-complete`)).toBe(
          "frontier",
        );
      }),
    );
  });

  it("test_short_nano", () => {
    const plain = word.filter((w) => !["debug", "prove", "theorem"].some((k) => w.includes(k)));
    run(
      fc.property(fc.array(plain, { minLength: 1, maxLength: 6 }), (words) => {
        const s = words.join(" ");
        const n = words.length;
        const want = n <= 3 && s.length < 40 ? "nano" : "fast";
        expect(heuristicTier(`　${s}\x1c`)).toBe(want);
      }),
    );
    expect(heuristicTier("")).toBe("nano");
  });

  it("test_no_match_returns_none", () => {
    run(
      fc.property(fc.array(word, { minLength: 7, maxLength: 12 }), (words) => {
        const s = words.join(" ");
        fc.pre(!/debug|implement|refactor|prove|theorem|repository|codebase/.test(s));
        expect(heuristicTier(s)).toBeNull();
      }),
    );
    expect(heuristicTier("explain how databases use b-trees in moderate detail")).toBeNull();
    // Deep wording blocks the short-message rule.
    expect(heuristicTier("prove it")).toBeNull();
  });
});

describe("TestResolveModel", () => {
  it("test_explicit_override", () => {
    run(
      fc.property(modelId, ws, (m, pad) => {
        const rc = new RouterConfig({ tierNanoModel: `${pad}${m}${pad}` });
        expect(resolveModelForTier("nano", rc, "gpt-4o-mini")).toBe(m);
      }),
    );
  });

  it("test_legacy_light_heavy", () => {
    run(
      fc.property(modelId, modelId, modelId, (light, heavy, fast) => {
        const rc = new RouterConfig({ tierLightModel: light, tierHeavyModel: heavy });
        expect(resolveModelForTier("fast", rc, "fallback")).toBe(light);
        expect(resolveModelForTier("balanced", rc, "fallback")).toBe(heavy);
        // The tier slot wins over the legacy slot.
        rc.tierFastModel = fast;
        expect(resolveModelForTier("fast", rc, "fallback")).toBe(fast);
      }),
    );
  });

  it("test_default_table", () => {
    const want: Record<ProductTier, string> = {
      nano: "gpt-4o-mini",
      fast: "gpt-4o-mini",
      balanced: "gpt-4o",
      specialist: "gpt-4o",
      frontier: "gpt-4o-turbo",
    };
    run(
      fc.property(tier, modelId, (t, fallback) => {
        expect(resolveModelForTier(t, new RouterConfig(), fallback)).toBe(want[t]);
        // A whitespace-only override is ignored.
        const blank = new RouterConfig({ tierNanoModel: " ", tierFrontierModel: "\t" });
        expect(resolveModelForTier(t, blank, fallback)).toBe(want[t]);
      }),
    );
  });
});

describe("test_smart_layer", () => {
  it("test_classify_light_only_skips_llm", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.constantFrom("light_only", "heavy_only"), async (t, m) => {
        const { client, chat } = fakeLlm();
        const rc = new RouterConfig({ tierClassifier: m as "light_only" });
        const out = await classifyProductTier({ userText: t, routerConfig: rc, llmClient: client });
        expect(out.tier).toBe(m === "light_only" ? "fast" : "balanced");
        expect(out.skippedClassifier).toBe(true);
        expect(out.skipReason).toBe(m);
        expect(out.classifyMs).toBeGreaterThanOrEqual(0);
        expect(chat).not.toHaveBeenCalled();
      }),
      { numRuns: 20 },
    );
  });

  it("test_classify_forced_tier", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), tier, async (t, forced) => {
        const { client, chat } = fakeLlm();
        const out = await classifyProductTier({
          userText: t,
          routerConfig: new RouterConfig({ tierClassifier: "qwen" }),
          llmClient: client,
          forcedTier: forced,
        });
        expect(out.tier).toBe(forced);
        expect(out.skippedClassifier).toBe(true);
        expect(out.skipReason).toBe("forced_tier");
        expect(chat).not.toHaveBeenCalled();
      }),
      { numRuns: 20 },
    );
  });

  it("test_gpt_4o_mini_classifier_ignores_remote_router_url", async () => {
    h.off = true;
    const { client, chat } = fakeLlm(async () => reply('{"tier":"fast"}'));
    const rc = new RouterConfig({
      tierClassifier: "gpt_4o_mini",
      tierRouterApiBase: "https://router.example/v1",
      tierRouterApiKey: "should-not-be-used-for-mini",
    });
    await classifyProductTier({ userText: LONG, routerConfig: rc, llmClient: client });
    expect(configOf(chat)?.apiBase).toBeNull();
    expect(configOf(chat)?.apiKey).toBeNull();
  });

  it("test_classify_llm_json", async () => {
    h.off = true;
    await fc.assert(
      fc.asyncProperty(tier, fc.string({ minLength: 1 }), modelId, async (t, text, m) => {
        const { client, chat } = fakeLlm(async () => reply(`{"tier": "${t}"}`));
        const rc = new RouterConfig({ tierClassifier: "gpt_4o_mini", tierClassifierLlmModel: m });
        const out = await classifyProductTier({
          userText: text,
          routerConfig: rc,
          llmClient: client,
        });
        expect(out.tier).toBe(t);
        expect(out.skippedClassifier).toBe(false);
        expect(out.skipReason).toBe("classifier_llm");
        expect(chat).toHaveBeenCalledTimes(1);
        const [messages, opts] = chat.mock.calls[0] ?? [];
        expect(opts?.autoSession).toBe(false);
        expect(opts?.config?.jsonMode).toBe(true);
        expect(opts?.config?.model).toBe(m);
        expect(opts?.config?.maxTokens).toBe(128);
        expect(messages?.[1]).toEqual({
          role: "user",
          content: `User message:\n"""${pyStrip(text)}"""\n\nJSON tier classification:`,
        });
      }),
      { numRuns: 20 },
    );
  });

  it("test_qwen_uses_hf_defaults_when_only_hf_api_key", async () => {
    h.off = true;
    await fc.assert(
      fc.asyncProperty(modelId, async (token) => {
        overrideSettings({
          hfApiKey: ` ${token} `,
          llmRouteRouterApiBase: null,
          llmRouteRouterApiKey: null,
          llmRouteRouterModel: null,
        });
        const { client, chat } = fakeLlm(async () => reply('{"tier":"fast"}'));
        const rc = new RouterConfig({ tierClassifier: "qwen" });
        const out = await classifyProductTier({
          userText: LONG,
          routerConfig: rc,
          llmClient: client,
        });
        expect(out.tier).toBe("fast");
        const cfg = configOf(chat);
        expect(cfg?.apiBase).toBe(DEFAULT_HF_ROUTER_API_BASE);
        expect(cfg?.model).toBe(DEFAULT_HF_TIER_CLASSIFIER_MODEL);
        expect(cfg?.apiKey).toBe(token);
      }),
      { numRuns: 10 },
    );
  });

  it("test_qwen_local_short_prompt_still_requires_classifier_no_heuristic", async () => {
    overrideSettings({ llmRouteLocalRouterApiBase: null });
    const { client, chat } = fakeLlm();
    const rc = new RouterConfig({
      tierClassifier: "qwen_local",
      tierClassifierLlmModel: "qwen2.5",
    });
    await expect(
      classifyProductTier({ userText: "ok", routerConfig: rc, llmClient: client }),
    ).rejects.toThrow(/LLM_ROUTE_LOCAL_ROUTER_API_BASE/);
    expect(chat).not.toHaveBeenCalled();
  });

  it("test_qwen_local_always_calls_classifier_llm_for_short_message", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1024, max: 65535 }), async (port) => {
        const { client, chat } = fakeLlm();
        const rc = new RouterConfig({
          tierClassifier: "qwen_local",
          tierClassifierLlmModel: "qwen2.5",
          tierLocalRouterApiBase: `http://127.0.0.1:${port}/v1`,
        });
        const out = await classifyProductTier({
          userText: "ok",
          routerConfig: rc,
          llmClient: client,
        });
        expect(out.tier).toBe("balanced");
        expect(out.skipReason).toBe("classifier_llm");
        expect(chat).toHaveBeenCalledTimes(1);
        expect(configOf(chat)?.apiBase ?? "").toMatch(
          new RegExp(`^http://127\\.0\\.0\\.1:${port}`),
        );
      }),
      { numRuns: 10 },
    );
  });

  it("test_qwen_local_ignores_remote_router_api_base", async () => {
    h.off = true;
    overrideSettings({ llmRouteLocalRouterApiBase: null });
    const { client, chat } = fakeLlm();
    const rc = new RouterConfig({
      tierClassifier: "qwen_local",
      tierClassifierLlmModel: "qwen2.5",
      tierRouterApiBase: "https://router.huggingface.co/v1",
      tierRouterApiKey: "hf_fake",
    });
    await expect(
      classifyProductTier({
        userText: "hello world classifier path",
        routerConfig: rc,
        llmClient: client,
      }),
    ).rejects.toThrow(/tier_local_router_api_base/);
    expect(chat).not.toHaveBeenCalled();
  });

  it("test_qwen_local_requires_local_or_router_base", async () => {
    h.off = true;
    overrideSettings({ llmRouteLocalRouterApiBase: null });
    const { client, chat } = fakeLlm();
    const rc = new RouterConfig({
      tierClassifier: "qwen_local",
      tierClassifierLlmModel: "qwen2.5",
    });
    await expect(
      classifyProductTier({ userText: LONG, routerConfig: rc, llmClient: client }),
    ).rejects.toThrow(
      new TierClassifierError(
        "tier_classifier=qwen_local requires tier_local_router_api_base or " +
          "LLM_ROUTE_LOCAL_ROUTER_API_BASE (local OpenAI-compatible classifier URL only; " +
          "remote HF URL belongs in tier_router_api_base for mode=qwen).",
      ),
    );
    expect(chat).not.toHaveBeenCalled();
    // No model anywhere is reported first.
    overrideSettings({ llmRouteLocalRouterModel: null, llmRouteRouterModel: null });
    await expect(
      classifyProductTier({
        userText: LONG,
        routerConfig: new RouterConfig({ tierClassifier: "qwen_local" }),
        llmClient: client,
      }),
    ).rejects.toThrow(/requires tier_classifier_llm_model, LLM_ROUTE_LOCAL_ROUTER_MODEL/);
  });

  it("test_qwen_requires_hf_openai_or_router_token", async () => {
    h.off = true;
    overrideSettings({ hfApiKey: null, llmRouteRouterApiKey: null });
    const { client, chat } = fakeLlm();
    const rc = new RouterConfig({
      tierClassifier: "qwen",
      tierClassifierLlmModel: "Qwen/Qwen3-Test",
      tierRouterApiBase: "https://router.example/v1",
      tierRouterApiKey: "  ",
    });
    await expect(
      classifyProductTier({ userText: LONG, routerConfig: rc, llmClient: client }),
    ).rejects.toThrow(
      new TierClassifierError(
        "tier_classifier=qwen requires HF_API_KEY, tier_router_api_key, or LLM_ROUTE_ROUTER_API_KEY " +
          "(OpenAI is not used for this classifier call).",
      ),
    );
    expect(chat).not.toHaveBeenCalled();
  });

  it("test_classifier_llm_failure_propagates", async () => {
    h.off = true;
    const err = Object.assign(new Error("refused"), { name: "ConnectionError" });
    const { client } = fakeLlm(async () => {
      throw err;
    });
    const rc = new RouterConfig({ tierClassifier: "gpt_4o_mini" });
    await expect(
      classifyProductTier({ userText: LONG, routerConfig: rc, llmClient: client }),
    ).rejects.toBe(err);
  });

  it("test_classifier_unparseable_response_raises", async () => {
    h.off = true;
    const noTier = fc
      .string()
      .filter((s) => !/tier|complexity|nano|fast|balanced|specialist|frontier/i.test(s));
    await fc.assert(
      fc.asyncProperty(noTier, async (content) => {
        const { client } = fakeLlm(async () => reply(content));
        const rc = new RouterConfig({ tierClassifier: "gpt_4o_mini" });
        await expect(
          classifyProductTier({ userText: LONG, routerConfig: rc, llmClient: client }),
        ).rejects.toThrow(TierClassifierError);
      }),
      { numRuns: 20 },
    );
  });

  it("test_heuristic_shortcut_triggers_for_short_message", async () => {
    const { client, chat } = fakeLlm();
    const rc = new RouterConfig({ tierClassifier: "gpt_4o_mini" });
    const out = await classifyProductTier({ userText: "ok", routerConfig: rc, llmClient: client });
    expect(out.tier).toBe("nano");
    expect(out.skippedClassifier).toBe(true);
    expect(out.skipReason).toBe("heuristic_shortcut");
    expect(chat).not.toHaveBeenCalled();
  });

  it("test_heuristic_shortcut_disabled_calls_classifier_llm", async () => {
    const { client, chat } = fakeLlm();
    const rc = new RouterConfig({
      tierClassifier: "gpt_4o_mini",
      tierClassifierHeuristicShortcut: false,
    });
    const out = await classifyProductTier({ userText: "ok", routerConfig: rc, llmClient: client });
    expect(out.tier).toBe("balanced");
    expect(out.skippedClassifier).toBe(false);
    expect(out.skipReason).toBe("classifier_llm");
    expect(chat).toHaveBeenCalledTimes(1);
  });
});
