// Ported from tests/unit/agent/test_router_env_overrides.py @ continuum 2.1.0 (fa2f7de)
// LLM_ROUTE_* settings applied to RouterConfig. Values are generated; whitespace around them is
// trimmed the way Python's str.strip() does.
import { PY_WHITESPACE_CLASS, pyStrip } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import { applyLlmRouteEnvOverrides, RouterConfig } from "../../src/index.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 30 });
};

const WS = [..." \t\n 　"].filter((c) => new RegExp(`[${PY_WHITESPACE_CLASS}]`).test(c));
const value = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9/:._-]{0,30}$/);
const padded = fc
  .tuple(fc.constantFrom("", ...WS), value, fc.constantFrom("", ...WS))
  .map(([a, v, b]) => ({ raw: `${a}${v}${b}`, value: v }));

const CLEARED = {
  llmRouteTierClassifier: null,
  llmRouteRouterModel: null,
  llmRouteRouterApiBase: null,
  llmRouteRouterApiKey: null,
  llmRouteForceCompletionModel: null,
  llmRouteTierClassifierHeuristicShortcut: null,
  llmRouteLocalRouterApiBase: null,
  llmRouteLocalRouterApiKey: null,
  llmRouteLocalRouterModel: null,
  hfApiKey: null,
};

/** Ensure llm_route_* don't leak from a real .env during tests (the clear_overrides fixture). */
const set = (values: Record<string, unknown>): void => overrideSettings({ ...CLEARED, ...values });

beforeEach(() => overrideSettings(CLEARED));

describe("test_router_env_overrides", () => {
  it("test_apply_llm_route_env_overrides_full", () => {
    run(
      fc.property(padded, padded, padded, padded, (model, base, key, force) => {
        set({
          llmRouteTierClassifier: " QWEN ",
          llmRouteRouterModel: model.raw,
          llmRouteRouterApiBase: base.raw,
          llmRouteRouterApiKey: key.raw,
          llmRouteForceCompletionModel: force.raw,
        });
        const rc = new RouterConfig();
        applyLlmRouteEnvOverrides(rc);
        expect(rc.tierClassifier).toBe("qwen");
        expect(rc.tierClassifierLlmModel).toBe(model.value);
        expect(rc.tierRouterApiBase).toBe(base.value);
        expect(rc.tierRouterApiKey).toBe(key.value);
        expect(rc.tierForceCompletionModel).toBe(force.value);
      }),
    );
  });

  it("test_local_router_model_applied_for_qwen_local_only", () => {
    run(
      fc.property(padded, padded, (local, hf) => {
        set({
          llmRouteTierClassifier: "qwen_local",
          llmRouteLocalRouterModel: local.raw,
          llmRouteRouterModel: hf.raw,
        });
        const rc = new RouterConfig();
        applyLlmRouteEnvOverrides(rc);
        expect(rc.tierClassifier).toBe("qwen_local");
        expect(rc.tierClassifierLlmModel).toBe(local.value);
        // Without a local model id, qwen_local falls back to the router model.
        set({ llmRouteTierClassifier: "qwen_local", llmRouteRouterModel: hf.raw });
        expect(applyLlmRouteEnvOverrides(new RouterConfig()).tierClassifierLlmModel).toBe(hf.value);
      }),
    );
  });

  it("test_apply_llm_route_local_router_env", () => {
    run(
      fc.property(padded, padded, (base, key) => {
        set({ llmRouteLocalRouterApiBase: base.raw, llmRouteLocalRouterApiKey: key.raw });
        const rc = new RouterConfig();
        applyLlmRouteEnvOverrides(rc);
        expect(rc.tierLocalRouterApiBase).toBe(base.value);
        expect(rc.tierLocalRouterApiKey).toBe(key.value);
      }),
    );
  });

  it("test_heuristic_shortcut_false_from_env", () => {
    set({ llmRouteTierClassifierHeuristicShortcut: false });
    const rc = new RouterConfig();
    expect(rc.tierClassifierHeuristicShortcut).toBe(true);
    applyLlmRouteEnvOverrides(rc);
    expect(rc.tierClassifierHeuristicShortcut).toBe(false);
    // Unset (null) leaves the config's own value alone.
    set({});
    const kept = new RouterConfig({ tierClassifierHeuristicShortcut: false });
    expect(applyLlmRouteEnvOverrides(kept).tierClassifierHeuristicShortcut).toBe(false);
  });

  it("test_router_model_env_not_applied_for_gpt_4o_mini", () => {
    run(
      fc.property(padded, fc.constantFrom("gpt_4o_mini", "light_only", "heavy_only"), (m, tc) => {
        set({ llmRouteRouterModel: m.raw });
        const rc = new RouterConfig({ tierClassifier: tc });
        applyLlmRouteEnvOverrides(rc);
        expect(rc.tierClassifierLlmModel).toBeNull();
      }),
    );
  });

  it("test_invalid_classifier_env_ignored", () => {
    const valid = new Set(["light_only", "heavy_only", "gpt_4o_mini", "qwen", "qwen_local"]);
    run(
      fc.property(
        fc.string().filter((s) => !valid.has(pyStrip(s).toLowerCase())),
        (raw) => {
          set({ llmRouteTierClassifier: raw });
          const rc = new RouterConfig();
          const before = rc.tierClassifier;
          applyLlmRouteEnvOverrides(rc);
          expect(rc.tierClassifier).toBe(before);
        },
      ),
    );
  });
});
