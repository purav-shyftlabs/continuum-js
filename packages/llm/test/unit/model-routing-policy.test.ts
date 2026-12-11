// Ported from tests/unit/llm/test_model_routing_policy.py @ continuum 2.1.0 (fa2f7de)
//
// The data-label model-routing gate in LLMClient.chat()/chatStream(). The run context is a plain
// object with data_labels (create_run_context belongs to 01-WP1); the executor/runner classes of the
// Python file port with 01-WP6.
import {
  getActivePolicy,
  ModelAccessDeniedError,
  PolicyDecision,
  type PolicyStore,
  useActivePolicy,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { LLMClient } from "../../src/client.js";
import type { PolicyGateOptions } from "../../src/client-support.js";
import { LLMConfig } from "../../src/config.js";
import { fakeProvider, useProvider } from "./client-fakes.js";

const MODEL = "gemini/gemini-2.5-flash";
const client = () =>
  new LLMClient({ config: new LLMConfig({ model: MODEL }), enableLangfuse: false });
const chat = (c: LLMClient, gate: PolicyGateOptions = {}) =>
  c.chat([{ role: "user", content: "hi" }], { autoSession: false, ...gate });

function store(allowed: boolean, policyName: string | null = null) {
  const check = vi.fn(
    () => new PolicyDecision({ allowed, policyName, reason: allowed ? "ok" : "deny" }),
  );
  return { check, ps: { check } as unknown as PolicyStore };
}

const runContext = (labels: string[] = []) => ({ data_labels: new Set(labels) });
const labelSet = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 4 });

describe("TestModelRoutingPolicy", () => {
  it("test_exception_exists", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (model) => {
        const err = new ModelAccessDeniedError({ model, policyName: "p" });
        expect(err.message).toContain(model);
        expect(err.name).toBe("ModelAccessDeniedError");
      }),
      { numRuns: 30 },
    );
  });

  it("test_denied_label_raises_before_provider", async () => {
    const { check, ps } = store(false, "no_pii_gemini");
    const provider = fakeProvider();
    const gp = useProvider(provider);
    await expect(
      chat(client(), { policyStore: ps, policySubject: "agent", dataLabels: new Set(["pii"]) }),
    ).rejects.toBeInstanceOf(ModelAccessDeniedError);
    expect(gp).not.toHaveBeenCalled();
    expect(provider.acomplete).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledExactlyOnceWith(["agent", "pii"], `llm:${MODEL}`);
  });

  it("test_allowed_label_proceeds_to_provider", async () => {
    // Labels are folded in after the subject in code-point order, whatever the insertion order.
    await fc.assert(
      fc.asyncProperty(labelSet, async (labels) => {
        const { check, ps } = store(true);
        const provider = fakeProvider();
        const gp = useProvider(provider);
        await chat(client(), {
          policyStore: ps,
          policySubject: "agent",
          dataLabels: new Set(labels),
        });
        expect(provider.acomplete).toHaveBeenCalledOnce();
        const subjects = labels.length ? ["agent", ...[...labels].sort()] : "agent";
        expect(check).toHaveBeenCalledExactlyOnceWith(subjects, `llm:${MODEL}`);
        gp.mockRestore();
      }),
      { numRuns: 20 },
    );
  });

  it("test_no_policy_store_means_no_gate", async () => {
    const provider = fakeProvider();
    useProvider(provider);
    await chat(client());
    expect(provider.acomplete).toHaveBeenCalledOnce();
  });

  it("test_subject_only_when_no_labels", async () => {
    const { check, ps } = store(true);
    useProvider(fakeProvider());
    await chat(client(), { policyStore: ps, policySubject: "agent" });
    expect(check).toHaveBeenCalledExactlyOnceWith("agent", `llm:${MODEL}`);
  });
});

describe("TestChatStreamGate", () => {
  it("test_stream_denied_raises_before_streaming", async () => {
    const { check, ps } = store(false, "p");
    const provider = fakeProvider(undefined, []);
    const gp = useProvider(provider);
    await useActivePolicy(ps, "agent", runContext(["pii"]), async () => {
      const drain = async () => {
        for await (const _ of client().chatStream([{ role: "user", content: "hi" }])) {
          // drained
        }
      };
      await expect(drain()).rejects.toBeInstanceOf(ModelAccessDeniedError);
    });
    expect(gp).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith(["agent", "pii"], `llm:${MODEL}`);
  });

  it("test_stream_allowed_proceeds", async () => {
    const { ps } = store(true);
    const chunk = {
      id: null,
      model: MODEL,
      content: "ok",
      role: null,
      tool_calls: null,
      finish_reason: null,
      is_finished: false,
    };
    useProvider(fakeProvider(undefined, [chunk]));
    const chunks: unknown[] = [];
    await useActivePolicy(ps, "agent", runContext(["pii"]), async () => {
      for await (const c of client().chatStream([{ role: "user", content: "hi" }])) chunks.push(c);
    });
    expect(chunks).toHaveLength(1);
  });
});

describe("TestAmbientPolicyContext", () => {
  it("test_use_active_policy_sets_and_resets", () => {
    expect(getActivePolicy()).toBeNull();
    useActivePolicy(store(true).ps, "agent", runContext(["pii"]), () => {
      const ap = getActivePolicy();
      expect(ap?.subject).toBe("agent");
      expect(ap?.dataLabels).toEqual(new Set(["pii"]));
    });
    expect(getActivePolicy()).toBeNull();
  });

  it("test_active_policy_reads_labels_live", () => {
    const ctx = runContext();
    useActivePolicy(store(true).ps, "agent", ctx, () => {
      ctx.data_labels.add("phi"); // tainted AFTER the context was published
      expect(getActivePolicy()?.dataLabels).toEqual(new Set(["phi"]));
    });
  });

  it("test_chat_uses_ambient_policy_when_not_passed", async () => {
    const { check, ps } = store(false, "no_pii_gemini");
    const provider = fakeProvider();
    useProvider(provider);
    await useActivePolicy(ps, "agent", runContext(["pii"]), async () => {
      await expect(chat(client())).rejects.toBeInstanceOf(ModelAccessDeniedError);
    });
    expect(provider.acomplete).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith(["agent", "pii"], `llm:${MODEL}`);
  });

  it("test_explicit_params_take_precedence_over_ambient", async () => {
    const ambient = store(false);
    const explicit = store(true);
    const provider = fakeProvider();
    useProvider(provider);
    await useActivePolicy(ambient.ps, "ambient", runContext(["pii"]), async () => {
      await chat(client(), { policyStore: explicit.ps, policySubject: "explicit" });
    });
    expect(provider.acomplete).toHaveBeenCalledOnce();
    const llmCalls = (calls: unknown[][]) => calls.filter((c) => String(c[1]).startsWith("llm:"));
    expect(llmCalls(explicit.check.mock.calls)).toHaveLength(1);
    expect(llmCalls(ambient.check.mock.calls)).toHaveLength(0);
  });

  it("test_no_ambient_no_explicit_means_no_gate", async () => {
    const provider = fakeProvider();
    useProvider(provider);
    await chat(client());
    expect(provider.acomplete).toHaveBeenCalledOnce();
  });
});
