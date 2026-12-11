// Ported from playground/gateway-multi-agent-shop/test_workflows.py @ continuum 2.1.0 (fa2f7de)
// How this demo's workflows are configured: the debate judge's input, the plain modes versus their
// System One variants, what happens without a backend (or without its key), the web page and the
// CLI examples. The reply-note tests are in workflows-replies.test.ts.
import { AgentResponse, TerminationType } from "@shyftlabs/continuum-agent";
import type {
  DebateAgent,
  LoopAgent,
  ReflectionAgent,
  RouterAgent,
  SupervisedSequentialAgent,
} from "@shyftlabs/continuum-agent/workflow";
import { getContainer } from "@shyftlabs/continuum-runtime";
import { SystemOneNotConfiguredError } from "@shyftlabs/continuum-system-one";
import { describe, expect, it, vi } from "vitest";
import { EXAMPLES } from "../src/cli.ts";
import { defaultConfig } from "../src/config.ts";
import * as web from "../src/web.ts";
import {
  type BaseWorkflow,
  MODES,
  type RouterShop,
  systemOneStatus,
  systemOneUnavailable,
} from "../src/workflows/index.ts";
import { JEV, noKey, SYSTEM_ONE_MODES, setBackend, shop, useBackend } from "./helpers.ts";

const agentOf = <T>(mode: string): T => shop(mode)._agent as T;
const router = (mode: string): RouterShop => shop<RouterShop>(mode);
const descriptions = (mode: string): Record<string, string> =>
  Object.fromEntries(agentOf<RouterAgent>(mode).routes.map((r) => [r.agentName, r.description]));

describe("TestDebateShop", () => {
  // A live run showed the judge receiving the first 2000 characters of each side, because the demo
  // used DebateConfig's defaults. The demo uses the mode the SDK provides for exactly this: each
  // side condenses its own argument before the judge sees it.
  it("test_each_side_summarises_its_own_argument_for_the_judge", () => {
    expect(agentOf<DebateAgent>("debate").debateConfig.summariseArguments).toBe(true);
  });

  it("test_the_limit_still_decides_which_sides_need_summarising", () => {
    // A side within the limit reaches the judge verbatim; only a side over it is summarised.
    expect(agentOf<DebateAgent>("debate").debateConfig.truncateChars).toBe(2000);
  });
});

// The four original modes are unchanged whatever .env says. Four more modes run the same workflows
// with System One turned on, using the backend .env names in SYSTEM_ONE_BACKEND. Without one, the
// System One modes are offered but refuse to run, with a message saying what to set.

describe("TestTheOriginalModesAreUnchanged", () => {
  useBackend(JEV);

  it("test_router_still_routes_with_the_llm", () => {
    expect(agentOf<RouterAgent>("router").routerConfig.routingStrategy).toBe("llm");
  });

  it("test_loop_still_stops_on_the_found_marker", () => {
    const term = agentOf<LoopAgent>("loop").termination;
    expect(term.type).toBe(TerminationType.OUTPUT_MATCH);
    expect(term.pattern).toBe("FOUND:");
  });

  it("test_reflection_and_supervised_still_use_the_llm_judge", () => {
    expect(agentOf<ReflectionAgent>("reflection").reflectionConfig.verdictMode).toBe("llm");
    expect(agentOf<SupervisedSequentialAgent>("supervised").supervisedConfig.verdictMode).toBe(
      "llm",
    );
  });
});

describe("TestTheSystemOneModes", () => {
  useBackend(JEV);

  it("test_all_four_are_offered_next_to_the_originals", () => {
    for (const [mode, original] of Object.entries(SYSTEM_ONE_MODES)) {
      expect(Object.hasOwn(MODES, mode) && Object.hasOwn(MODES, original)).toBe(true);
      // same workflow, opted in
      expect(MODES[mode]?.prototype).toBeInstanceOf(MODES[original] as never);
    }
  });

  it("test_router_system_one_asks_system_one_over_the_same_routes", () => {
    const plain = agentOf<RouterAgent>("router");
    const s1 = agentOf<RouterAgent>("router-system-one");
    expect(s1.routerConfig.routingStrategy).toBe("system_one_classifier");
    expect(s1.routes.map((r) => r.agentName)).toEqual(plain.routes.map((r) => r.agentName));
  });

  it("test_router_system_one_acts_only_on_a_confident_route", () => {
    // TypeSafe's intent-routing floor: below confidence 0.5, the request goes to the fallback.
    expect(agentOf<RouterAgent>("router-system-one").routerConfig.systemOneMinConfidence).toBe(0.5);
    expect(agentOf<RouterAgent>("router").routerConfig.systemOneMinConfidence).toBeNull();
  });

  it("test_an_unsure_router_asks_a_clarifying_question", () => {
    const s1 = router("router-system-one");
    expect((s1._agent as RouterAgent).fallbackAgentName).toBe("clarify-agent");
    const clarify = s1._specialistAgents["clarify-agent"];
    expect(clarify?.tools ?? []).toHaveLength(0); // it asks; it does not act
    expect(clarify?.instructions).toContain("clarifying question");
    // Routing is per message, without history: a bare "yes" would be unsure again, so the agent
    // asks for one concrete request the router can place.
    expect(clarify?.instructions).toContain("one concrete request");
  });

  it("test_support_no_longer_claims_unclear_requests", () => {
    const desc = descriptions("router-system-one");
    expect(desc["support-agent"]).not.toContain("unclear intent");
    for (const kept of ["pet care advice", "nutrition questions", "general help", "greetings"]) {
      expect(desc["support-agent"]).toContain(kept);
    }
  });

  it("test_the_plain_router_keeps_its_support_route", () => {
    expect(descriptions("router")["support-agent"]).toContain("unclear intent");
  });

  it("test_the_plain_router_still_falls_back_to_support", () => {
    const plain = router("router");
    expect((plain._agent as RouterAgent).fallbackAgentName).toBe("support-agent");
    expect(Object.hasOwn(plain._specialistAgents, "clarify-agent")).toBe(false);
  });

  it("test_support_stays_a_real_route", () => {
    // A pet-care question still reaches support-agent, not the clarifier.
    const routes = agentOf<RouterAgent>("router-system-one").routes.map((r) => r.agentName);
    expect(routes).toContain("support-agent");
    expect(routes).not.toContain("clarify-agent");
  });

  it("test_no_route_hands_the_message_to_the_clarifier", async () => {
    const s1 = router("router-system-one");
    s1._initialized = true;
    s1._container = null;
    vi.spyOn(s1._agent as RouterAgent, "route").mockResolvedValue(null);
    const run = vi.fn(async () => new AgentResponse({ content: "Which would you like?" }));
    s1._runner = { run } as never;
    // RouterShop.chat asks the container for an LLM client; give it a stub.
    getContainer().setLlmClient({ chat: vi.fn() } as never);
    const reply = await s1.chat("find a toy and add it", "u", "c");
    expect((run.mock.calls[0] as unknown as [{ name: string }])[0].name).toBe("clarify-agent");
    expect(reply.startsWith("[→ clarify-agent]")).toBe(true);
  });

  it("test_both_router_modes_offer_an_ambiguous_query", () => {
    // Live, Jev's confidence on this one was 0.34-0.43: below the 0.5 floor.
    expect(EXAMPLES.router?.some((q) => q.includes("chewing shoes"))).toBe(true);
  });

  it("test_loop_system_one_lets_system_one_decide_completion", () => {
    const term = agentOf<LoopAgent>("loop-system-one").termination;
    expect(term.type).toBe(TerminationType.SYSTEM_ONE_CLASSIFIER);
    expect(term.maxIterations).toBe(5);
  });

  it("test_reflection_system_one_keeps_the_shops_checklist", () => {
    const plain = agentOf<ReflectionAgent>("reflection").reflectionConfig;
    const s1 = agentOf<ReflectionAgent>("reflection-system-one").reflectionConfig;
    expect(s1.verdictMode).toBe("system_one_classifier");
    expect(s1.critiquePrompt).toBe(plain.critiquePrompt); // the checklist reaches System One
  });

  it("test_supervised_system_one_keeps_the_quality_bar", () => {
    const s1 = agentOf<SupervisedSequentialAgent>("supervised-system-one").supervisedConfig;
    expect(s1.verdictMode).toBe("system_one_classifier");
    expect(s1.qualityThreshold).toBeCloseTo(0.7);
  });

  const configOf: Record<string, (wf: BaseWorkflow) => { systemOneBackend: string | null }> = {
    "router-system-one": (wf) => (wf._agent as RouterAgent).routerConfig,
    "loop-system-one": (wf) => (wf._agent as LoopAgent).termination,
    "reflection-system-one": (wf) => (wf._agent as ReflectionAgent).reflectionConfig,
    "supervised-system-one": (wf) => (wf._agent as SupervisedSequentialAgent).supervisedConfig,
  };
  for (const mode of Object.keys(SYSTEM_ONE_MODES)) {
    it(`test_they_use_the_backend_named_in_env[${mode}]`, () => {
      // No backend spec of their own, so SYSTEM_ONE_BACKEND decides.
      expect(configOf[mode]?.(shop(mode)).systemOneBackend).toBeNull();
    });
  }

  it("test_every_mode_has_a_description", () => {
    for (const mode of Object.keys(SYSTEM_ONE_MODES)) {
      expect(defaultConfig.modeDescriptions[mode]).toContain("System One");
    }
  });
});

describe("TestWithoutABackendInEnv", () => {
  useBackend();

  it("test_the_system_one_modes_say_what_to_set", () => {
    for (const [mode, original] of Object.entries(SYSTEM_ONE_MODES)) {
      expect(systemOneUnavailable(mode)).toContain("SYSTEM_ONE_BACKEND");
      expect(systemOneUnavailable(original)).toBeNull();
    }
  });

  it("test_a_system_one_mode_cannot_be_built_without_one", () => {
    expect(() => shop("router-system-one")).toThrow(SystemOneNotConfiguredError);
  });

  it("test_the_original_modes_still_build", () => {
    for (const original of Object.values(SYSTEM_ONE_MODES)) shop(original);
  });

  it("test_status_reports_it", () => {
    expect(systemOneStatus().configured).toBe(false);
    setBackend(JEV);
    const status = systemOneStatus();
    expect(status.configured).toBe(true);
    expect(status.backend).toBe(JEV);
  });
});

// SYSTEM_ONE_BACKEND set but its key commented out: the backend cannot be built, so every System
// One decision would fail and fall back while the dropdown offered the modes as working.
describe("TestWithABackendButNoKey", () => {
  useBackend(JEV);

  it("test_status_is_configured_but_not_ready", () => {
    noKey();
    const status = systemOneStatus();
    expect(status.configured).toBe(true);
    expect(status.ready).toBe(false);
    expect(status.problem).toContain("OPENROUTER_API_KEY");
  });

  it("test_with_the_key_it_is_ready", () => {
    const status = systemOneStatus();
    expect(status.ready).toBe(true);
    expect(status.problem).toBeNull();
  });

  it("test_the_system_one_modes_name_the_missing_key", () => {
    noKey();
    for (const [mode, original] of Object.entries(SYSTEM_ONE_MODES)) {
      expect(systemOneUnavailable(mode)).toContain("OPENROUTER_API_KEY");
      expect(systemOneUnavailable(original)).toBeNull();
    }
  });

  it("test_the_page_shows_them_disabled_naming_the_key", () => {
    noKey();
    const page = web.index();
    for (const mode of Object.keys(SYSTEM_ONE_MODES)) {
      expect(page).toContain(`value="${mode}" disabled`);
    }
    expect(page).toContain("OPENROUTER_API_KEY");
  });
});

describe("TestTheWebUI", () => {
  useBackend();

  it("test_the_page_offers_the_system_one_modes", () => {
    setBackend(JEV);
    const page = web.index();
    for (const mode of Object.keys(SYSTEM_ONE_MODES)) {
      expect(page).toContain(`value="${mode}"`);
      expect(page).not.toContain(`value="${mode}" disabled`);
    }
    expect(page).toContain(JEV);
  });

  it("test_without_a_backend_they_are_shown_disabled", () => {
    const page = web.index();
    for (const mode of Object.keys(SYSTEM_ONE_MODES)) {
      expect(page).toContain(`value="${mode}" disabled`);
    }
    expect(page).toContain("SYSTEM_ONE_BACKEND");
  });

  it("test_chat_refuses_a_system_one_mode_without_building_it", async () => {
    vi.spyOn(web.deps, "createWorkflow").mockImplementation(() => {
      throw new Error("must not build");
    });
    const req = { message: "hi", user_id: "u", conversation_id: "c", mode: "router-system-one" };
    expect((await web.chat(req)).response).toContain("SYSTEM_ONE_BACKEND");
  });

  it("test_an_init_failure_with_no_message_is_reported_not_a_500", async () => {
    // Live: an MCP ConnectTimeout reached getWorkflow with an empty message, so the reply must still
    // name the error, on every later request too (the error is cached).
    web.initErrors.clear();
    web.workflows.clear();
    class Boom extends Error {}
    const failing = {
      initialize: async () => {
        throw new Boom("");
      },
    } as unknown as BaseWorkflow;
    const req = { message: "hi", user_id: "u", conversation_id: "c", mode: "router" };
    try {
      vi.spyOn(web.deps, "createWorkflow").mockReturnValue(failing);
      const first = await web.chat(req);
      vi.restoreAllMocks();
      const again = await web.chat(req);
      for (const out of [first, again]) {
        expect(out.response).toContain("Failed to initialize 'router'");
        expect(out.response).toContain("Boom"); // an empty message still names the error
      }
    } finally {
      web.initErrors.clear();
    }
  });

  it("test_status_includes_system_one", () => {
    setBackend(JEV);
    const status = web.status() as { system_one: { configured: boolean; backend: string } };
    expect(status.system_one.configured).toBe(true);
    expect(status.system_one.backend).toBe(JEV);
  });
});

describe("TestTheCLI", () => {
  it("test_every_system_one_mode_has_example_queries", () => {
    for (const [mode, original] of Object.entries(SYSTEM_ONE_MODES)) {
      expect(EXAMPLES[mode]).toEqual(EXAMPLES[original]);
    }
  });
});

// Live, loop-system-one on "find me something under $10" ran all 5 rounds: search_products has no
// price filter and the agent asked the user which product type, which no one answers inside a loop.

describe("TestTheBudgetSearch", () => {
  useBackend(JEV);

  // Both loop modes, so a side-by-side comparison stays fair.
  for (const mode of ["loop", "loop-system-one"]) {
    it(`test_the_searcher_filters_by_price_itself[${mode}]`, () => {
      const text = agentOf<LoopAgent>(mode).agent.instructions;
      expect(text).toContain("cannot filter by price");
      expect(text).toContain("compare their prices yourself");
    });
  }

  for (const mode of ["loop", "loop-system-one"]) {
    it(`test_the_searcher_does_not_ask_the_user[${mode}]`, () => {
      expect(agentOf<LoopAgent>(mode).agent.instructions).toContain("no one can answer");
    });
  }
});
