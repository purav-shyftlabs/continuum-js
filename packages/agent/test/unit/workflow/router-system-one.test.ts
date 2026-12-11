// Ported from tests/unit/agent/test_router_system_one.py @ continuum 2.1.0 (fa2f7de)
// RouterAgent with routingStrategy "system_one_classifier": a Choice over the route names plus
// "none". A missing backend is a construction error, the kill switch sends it back to the LLM route,
// and a classifier that fails means "no route" (the fallback agent), never a guess. Distributions,
// confidences and requests are generated.
import { AccessPolicy, PolicyStore, useActivePolicy } from "@shyftlabs/continuum-core";
import { SpanScope } from "@shyftlabs/continuum-observability";
import {
  registerBackend,
  type SystemOneClassifier,
  SystemOneNotConfiguredError,
} from "@shyftlabs/continuum-system-one";
import {
  captureLogs,
  FakeClassifier,
  LEVELS,
  overrideSettings,
  useCleanSystemOneState,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, type Mock, vi } from "vitest";
import { AgentResponse, Route, RouterConfig } from "../../../src/index.js";
import {
  createRouterAgent,
  RouterAgent,
  type WorkflowLlmClient,
} from "../../../src/workflow/index.js";
import { Down, setClassifier, useApprovalContainer } from "../approval-system-one-fakes.js";
import { agent, FakeWorkflowRunner, text } from "./fake-runner.js";

useCleanSystemOneState();
useApprovalContainer();

const routes = () => [
  new Route({ agentName: "billing-agent", description: "Billing, payments, invoices, refunds" }),
  new Route({ agentName: "technical-agent", description: "Technical issues, bugs, outages" }),
];

const router = (config: ConstructorParameters<typeof RouterConfig>[0] = {}) =>
  new RouterAgent({
    name: "triage",
    routes: routes(),
    fallbackAgentName: "general-agent",
    routerConfig: new RouterConfig({ routingStrategy: "system_one_classifier", ...config }),
  });

type Dist = Record<string, number>;
const backend = (dist: Dist, rawConfidence: number | null = null) =>
  new FakeClassifier({ answer: () => ({ ...dist }), rawConfidence });
const use = (b: FakeClassifier): FakeClassifier => {
  setClassifier(b as unknown as SystemOneClassifier);
  return b;
};
const llm = (reply = "technical-agent") =>
  ({ chat: vi.fn(async () => ({ content: reply })) }) as unknown as WorkflowLlmClient & {
    chat: Mock;
  };

/** A normalised distribution over billing/technical/none whose winner is `top`. */
function dist(top: "billing-agent" | "technical-agent" | "none"): fc.Arbitrary<Dist> {
  return fc
    .tuple(
      fc.double({ min: 0.55, max: 0.95, noNaN: true }),
      fc.double({ min: 0, max: 1, noNaN: true }),
    )
    .map(([p, split]) => {
      const rest = ["billing-agent", "technical-agent", "none"].filter((l) => l !== top);
      return {
        [top]: p,
        [rest[0] as string]: (1 - p) * split,
        [rest[1] as string]: (1 - p) * (1 - split),
      };
    });
}
const runs = { numRuns: 10 };

/** The output the router.route span was given last. */
function spanOutputs() {
  const spy = vi.spyOn(SpanScope.prototype, "setOutput");
  return () => spy.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

describe("TestOffByDefault", () => {
  it("test_the_default_strategy_is_still_llm", () => {
    expect(new RouterConfig().routingStrategy).toBe("llm");
  });
});

describe("TestConstruction", () => {
  it("test_opting_in_with_no_backend_is_an_error", () => {
    let err: unknown;
    try {
      router();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SystemOneNotConfiguredError);
    expect(String((err as Error).message)).toContain("triage");
  });

  it("test_a_container_backend_satisfies_it", () => {
    use(backend({}));
    expect(() => router()).not.toThrow();
  });

  it("test_the_routers_own_backend_spec_satisfies_it", () => {
    expect(() => router({ systemOneBackend: "jev:jev-latest" })).not.toThrow();
  });

  it("test_the_spec_is_serialised", () => {
    const r = router({ systemOneBackend: "jev:jev-latest" });
    expect(r.routerConfig.toDict().system_one_backend).toBe("jev:jev-latest");
  });
});

describe("TestRouting", () => {
  it("test_the_most_probable_route_is_chosen", async () => {
    await fc.assert(
      fc.asyncProperty(dist("technical-agent"), text, async (d, input) => {
        use(backend(d));
        const client = llm();
        expect(await router().route(input, { llmClient: client })).toBe("technical-agent");
        expect(client.chat).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_the_question_offers_every_route_plus_none", async () => {
    await fc.assert(
      fc.asyncProperty(dist("billing-agent"), text, async (d, input) => {
        const b = use(backend(d));
        await router().route(input);
        const [state, questions] = b.calls[0] as unknown as [
          unknown,
          Record<string, { kind: string; labels: Map<string, unknown> }>,
        ];
        const [question] = Object.values(questions);
        expect(question?.kind).toBe("choice");
        expect(new Set(question?.labels.keys())).toEqual(
          new Set(["billing-agent", "technical-agent", "none"]),
        );
        expect(String(question?.labels.get("billing-agent"))).toContain("Billing, payments");
        expect(state).toBe(input);
      }),
      runs,
    );
  });

  it("test_labels_are_statements_an_nli_backend_can_test", async () => {
    const b = use(backend({ "billing-agent": 0.8, "technical-agent": 0.1, none: 0.1 }));
    await router().route("x");
    const [question] = Object.values(b.calls[0]?.[1] ?? {}) as unknown as {
      labels: Map<string, unknown>;
    }[];
    expect(question?.labels.get("billing-agent")).toBe(
      "This request is about Billing, payments, invoices, refunds.",
    );
    expect(question?.labels.get("none")).toBe("This request is about something else.");
  });

  it("test_none_means_no_route", async () => {
    await fc.assert(
      fc.asyncProperty(dist("none"), text, async (d, input) => {
        const b = use(backend(d));
        expect(await router().route(input)).toBeNull();
        expect(b.calls.length).toBeGreaterThan(0);
      }),
      runs,
    );
  });

  it("test_the_routers_own_backend_is_used_over_the_default", async () => {
    const dflt = use(backend({ "billing-agent": 0.9, "technical-agent": 0.05, none: 0.05 }));
    const own = backend({ "billing-agent": 0.05, "technical-agent": 0.9, none: 0.05 });
    registerBackend("routerfake", () => own as unknown as SystemOneClassifier);
    expect(await router({ systemOneBackend: "routerfake:m" }).route("x")).toBe("technical-agent");
    expect(dflt.calls).toEqual([]);
  });

  it("test_a_custom_router_still_runs_first", async () => {
    const b = use(backend({ "billing-agent": 0.9, "technical-agent": 0.05, none: 0.05 }));
    const r = new RouterAgent({
      name: "triage",
      routes: routes(),
      routerConfig: new RouterConfig({ routingStrategy: "system_one_classifier" }),
      customRouter: () => "technical-agent",
    });
    expect(await r.route("x")).toBe("technical-agent");
    expect(b.calls).toEqual([]);
  });
});

describe("TestWhenTheClassifierCannotAnswer", () => {
  it("test_a_failure_means_no_route_not_a_guess", async () => {
    const down = new Down();
    const classify = vi.spyOn(down, "classify");
    setClassifier(down as unknown as SystemOneClassifier);
    const client = llm();
    expect(await router().route("x", { llmClient: client })).toBeNull();
    expect(classify).toHaveBeenCalled();
    expect(client.chat).not.toHaveBeenCalled();
  });

  it("test_a_policy_denial_also_means_no_route", async () => {
    const b = new FakeClassifier({
      answer: () => ({ "billing-agent": 0.9, "technical-agent": 0.05, none: 0.05 }),
      egress: "remote",
    });
    use(b);
    const store = new PolicyStore({
      policies: [
        new AccessPolicy({
          name: "phi-local",
          subjects: ["phi"],
          resources: ["system_one:remote:*"],
          effect: "deny",
        }),
      ],
    });
    const r = router();
    const denied = await useActivePolicy(store, "triage", { data_labels: new Set(["phi"]) }, () =>
      r.route("x"),
    );
    expect(denied).toBeNull();
    expect(b.calls).toEqual([]);
    // Outside the tainted run the same router reaches the classifier.
    expect(await r.route("x")).toBe("billing-agent");
  });
});

describe("TestTheKillSwitch", () => {
  it("test_disabled_falls_back_to_the_llm_route", async () => {
    const b = use(backend({ "billing-agent": 0.9, "technical-agent": 0.05, none: 0.05 }));
    overrideSettings({ systemOneDisabled: true });
    const client = llm("technical-agent");
    expect(await router().route("x", { llmClient: client })).toBe("technical-agent");
    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(b.calls).toEqual([]);
  });
});

describe("TestProvenance", () => {
  it("test_the_trace_says_the_classifier_decided", async () => {
    await fc.assert(
      fc.asyncProperty(dist("technical-agent"), async (d) => {
        use(backend(d));
        const last = spanOutputs();
        await router().route("x");
        const out = last();
        expect(out.decided_by).toBe("system_one");
        expect(out.selected_route).toBe("technical-agent");
        expect(out.backend).toBe("fake");
        expect((out.probabilities as Dist)["technical-agent"]).toBeCloseTo(
          d["technical-agent"] as number,
        );
        vi.restoreAllMocks();
      }),
      runs,
    );
  });

  it("test_the_trace_says_when_the_kill_switch_sent_it_to_the_llm", async () => {
    use(backend({}));
    overrideSettings({ systemOneDisabled: true });
    const last = spanOutputs();
    await router().route("x", { llmClient: llm() });
    expect(last().decided_by).toBe("legacy");
    vi.restoreAllMocks();
  });
});

describe("TestTheFactory", () => {
  it("test_create_router_agent_accepts_the_strategy", () => {
    use(backend({}));
    const r = createRouterAgent("triage", [["billing", "Billing"]], {
      strategy: "system_one_classifier",
    });
    expect(r.routerConfig.routingStrategy).toBe("system_one_classifier");
  });
});

const routerLogs = () => captureLogs({ logger: "continuum.agent.workflow.router" });
const messages = (logs: ReturnType<typeof routerLogs>, min: number = LEVELS.DEBUG) =>
  logs.records.filter((r) => r.levelno >= min).map((r) => r.getMessage());

describe("TestTheDecisionIsLogged", () => {
  it("test_a_route_decision_is_logged_with_backend_and_confidence", async () => {
    use(backend({ "billing-agent": 0.1, "technical-agent": 0.8, none: 0.1 }));
    const logs = routerLogs();
    await router().route("Production is down");
    const info = logs.records.filter((r) => r.levelno === LEVELS.INFO).map((r) => r.getMessage());
    const line = info.find((m) => m.includes("decided_by=system_one")) as string;
    expect(line).toContain("triage");
    expect(line).toContain("backend=fake");
    expect(line).toContain("route=technical-agent");
    expect(line).toContain("p=0.800");
    expect(line).not.toContain("Production is down");
  });

  it("test_none_is_logged_as_no_route", async () => {
    use(backend({ "billing-agent": 0.1, "technical-agent": 0.1, none: 0.8 }));
    const logs = routerLogs();
    await router().route("What's the weather?");
    const line = messages(logs).find((m) => m.includes("decided_by=system_one"));
    expect(line).toContain("route=none");
  });
});

describe("TestAMinimumConfidence", () => {
  const conf = (min: number, max: number) => fc.double({ min, max, noNaN: true });

  it("test_by_default_low_confidence_still_routes", async () => {
    await fc.assert(
      fc.asyncProperty(dist("billing-agent"), conf(0, 1), async (d, raw) => {
        use(backend(d, raw));
        expect(await router().route("x")).toBe("billing-agent");
      }),
      runs,
    );
  });

  it("test_below_the_floor_there_is_no_route", async () => {
    await fc.assert(
      fc.asyncProperty(dist("billing-agent"), conf(0, 0.4999), async (d, raw) => {
        use(backend(d, raw));
        const client = llm();
        expect(
          await router({ systemOneMinConfidence: 0.5 }).route("x", { llmClient: client }),
        ).toBeNull();
        expect(client.chat).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_at_or_above_the_floor_it_routes", async () => {
    await fc.assert(
      fc.asyncProperty(dist("billing-agent"), conf(0.5, 1), async (d, raw) => {
        use(backend(d, raw));
        expect(await router({ systemOneMinConfidence: 0.5 }).route("x")).toBe("billing-agent");
      }),
      runs,
    );
  });

  it("test_it_reads_the_backends_confidence_not_the_distribution", async () => {
    use(backend({ "billing-agent": 0.7, "technical-agent": 0.15, none: 0.15 }, 0.3));
    expect(await router({ systemOneMinConfidence: 0.5 }).route("x")).toBeNull();
  });

  it("test_a_backend_that_reports_no_confidence_gets_no_route", async () => {
    use(backend({ "billing-agent": 0.9, "technical-agent": 0.05, none: 0.05 }, null));
    const logs = routerLogs();
    expect(await router({ systemOneMinConfidence: 0.5 }).route("x")).toBeNull();
    expect(messages(logs, LEVELS.WARNING).some((m) => m.includes("reports no confidence"))).toBe(
      true,
    );
  });

  it("test_none_is_still_no_route", async () => {
    use(backend({ "billing-agent": 0.05, "technical-agent": 0.05, none: 0.9 }, 0.95));
    expect(await router({ systemOneMinConfidence: 0.5 }).route("x")).toBeNull();
  });

  it("test_the_log_line_and_trace_say_why", async () => {
    use(backend({ "billing-agent": 0.59, "technical-agent": 0.3, none: 0.11 }, 0.45));
    const logs = routerLogs();
    const last = spanOutputs();
    await router({ systemOneMinConfidence: 0.5 }).route("x");
    const line = messages(logs).find((m) => m.includes("decided_by=system_one")) as string;
    expect(line).toContain("route=billing-agent");
    expect(line).toContain("confidence=0.450");
    expect(line).toContain("below min_confidence=0.5");
    const out = last();
    expect(out.selected_route).toBeNull();
    expect(out.low_confidence).toBe(true);
    expect(out.confidence).toBeCloseTo(0.45);
    expect(out).not.toHaveProperty("raw_confidence");
    vi.restoreAllMocks();
  });

  it("test_execute_hands_a_low_confidence_request_to_the_fallback", async () => {
    use(backend({ "billing-agent": 0.59, "technical-agent": 0.3, none: 0.11 }, 0.45));
    const runner = new FakeWorkflowRunner({
      reply: () => new AgentResponse({ content: "ok" }),
      llmClient: llm(),
    });
    const getAgent = vi.spyOn(runner, "getAgent").mockImplementation((name) => agent(name));
    await router({ systemOneMinConfidence: 0.5 }).execute("x", runner);
    expect(getAgent.mock.calls[0]?.[0]).toBe("general-agent");
  });

  it.each([
    ["0.0", 0.0],
    ["-0.1", -0.1],
    ["1.5", 1.5],
  ])("test_the_floor_must_be_a_probability[%s]", (_id, bad) => {
    let err: unknown;
    try {
      new RouterConfig({ systemOneMinConfidence: bad });
    } catch (e) {
      err = e;
    }
    expect((err as Error).name).toBe("ValueError");
  });

  it("test_the_floor_is_serialised", () => {
    expect(
      new RouterConfig({ systemOneMinConfidence: 0.5 }).toDict().system_one_min_confidence,
    ).toBeCloseTo(0.5);
    expect(new RouterConfig().systemOneMinConfidence).toBeNull();
  });
});
