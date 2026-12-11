// Ported from tests/unit/agent/test_workflow_judge_calls.py @ continuum 2.1.0 (fa2f7de)
// The judging calls get what they need: the supervisor, critique, routing, loop-completion and
// critique-generation calls default to the normal LLM max_tokens (a cap is still settable); the
// critic and the loop check see the original request; an empty routing reply is no route and a
// route is selected only by its whole name; the loop reads COMPLETE from the reply's opening word.
// Caps, requests and drafts are generated alongside the Python examples.
import { settings } from "@shyftlabs/continuum-core";
import { SystemOneError } from "@shyftlabs/continuum-system-one";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentResponse,
  ReflectionConfig,
  type ReflectionConfigInit,
  Route,
  RouterConfig,
  type RouterConfigInit,
  TerminationConfig,
  type TerminationConfigInit,
  TerminationType,
} from "../../../src/index.js";
import {
  generateCritiquePrompt,
  LoopAgent,
  ReflectionAgent,
  RouterAgent,
  SupervisedConfig,
  type SupervisedConfigInit,
  SupervisedSequentialAgent,
} from "../../../src/workflow/index.js";
import { text } from "./fake-runner.js";
import {
  chatMessages,
  chatOptions,
  ctx,
  type FakeLlm,
  llm,
  logsOf,
  runnerOf,
  useWorkflowContainer,
  WARNING,
  worker,
} from "./iterative-fakes.js";

useWorkflowContainer();

const cap = fc.integer({ min: 1, max: 100_000 });
const runs = { numRuns: 10 };
const maxTokens = (l: FakeLlm) => chatOptions(l).config.maxTokens;
const promptOf = (l: FakeLlm, n = -1) => chatMessages(l, n)[0]?.content as string;

describe("TestTheSupervisorCallIsNotStarvedOfTokens", () => {
  const capOf = async (config: SupervisedConfigInit = {}) => {
    const sup = new SupervisedSequentialAgent({
      name: "sup",
      agents: [worker()],
      supervisedConfig: new SupervisedConfig(config),
    });
    const l = llm("SCORE: 0.9\nFEEDBACK: good");
    await sup.scoreOutput(1, "a", "task", "text", l);
    return maxTokens(l);
  };

  it("test_by_default_it_uses_the_normal_llm_default", async () => {
    expect(await capOf()).toBe(settings.defaultLlmMaxTokens);
  });

  it("test_a_cap_can_still_be_set", async () => {
    await fc.assert(
      fc.asyncProperty(cap, async (c) => {
        expect(await capOf({ supervisorMaxTokens: c })).toBe(c);
      }),
      runs,
    );
  });

  it("test_the_setting_is_serialised", () => {
    fc.assert(
      fc.property(cap, (c) => {
        expect(
          new SupervisedConfig({ supervisorMaxTokens: c }).toDict().supervisor_max_tokens,
        ).toBe(c);
      }),
    );
    expect(new SupervisedConfig().supervisorMaxTokens).toBeNull();
  });
});

describe("TestTheCritiqueCallIsNotStarvedOfTokens", () => {
  const capOf = async (config: ReflectionConfigInit = {}) => {
    const ref = new ReflectionAgent({
      name: "r",
      agent: worker(),
      reflectionConfig: new ReflectionConfig(config),
    });
    const l = llm("PASS");
    await ref.critique("draft", l);
    return maxTokens(l);
  };

  it("test_by_default_it_uses_the_normal_llm_default", async () => {
    expect(await capOf()).toBe(settings.defaultLlmMaxTokens);
  });

  it("test_a_cap_can_still_be_set", async () => {
    await fc.assert(
      fc.asyncProperty(cap, async (c) => {
        expect(await capOf({ reflectionMaxTokens: c })).toBe(c);
      }),
      runs,
    );
  });

  it("test_the_default_is_none", () => {
    expect(new ReflectionConfig().reflectionMaxTokens).toBeNull();
  });
});

describe("TestTheCriticSeesTheRequest", () => {
  it("test_execute_sends_the_original_request_before_the_draft", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Z][a-z ?]{3,20}$/),
        fc.stringMatching(/^[a-z][a-z .]{3,20}$/),
        async (request, draft) => {
          fc.pre(!request.includes(draft) && !draft.includes(request));
          const l = llm("PASS");
          await new ReflectionAgent({ name: "r", agent: worker() }).execute(
            request,
            runnerOf(draft),
            ctx(),
            l,
          );
          const joined = chatMessages(l).map((m) => String(m.content));
          const requestAt = joined.findIndex((c) => c.includes(request));
          const draftAt = joined.findIndex((c) => c.includes(draft));
          const promptAt = joined.findIndex(
            (c) => c.includes("PASS") && c.includes("NEEDS IMPROVEMENT"),
          );
          expect(requestAt).toBeGreaterThanOrEqual(0);
          expect(requestAt < draftAt && draftAt < promptAt).toBe(true);
        },
      ),
      runs,
    );
  });

  it("test_a_retry_still_critiques_against_the_original_request", async () => {
    // Attempt 2's input carries the previous draft and feedback; the critic is still shown what the
    // user asked, not that refinement input.
    await fc.assert(
      fc.asyncProperty(text, async (request) => {
        fc.pre(!request.includes("Previous attempt"));
        const l = llm("NEEDS IMPROVEMENT: add the country", "PASS");
        await new ReflectionAgent({ name: "r", agent: worker() }).execute(
          request,
          runnerOf("Paris.", "Paris, France."),
          ctx(),
          l,
        );
        const second = chatMessages(l, 1).map((m) => String(m.content));
        expect(second[0]?.endsWith(request)).toBe(true);
        expect(second.some((c) => c.includes("Previous attempt"))).toBe(false);
      }),
      runs,
    );
  });

  it("test_without_a_request_the_critique_is_unchanged", async () => {
    // Direct callers of critique that pass no request keep the two messages.
    const l = llm("PASS");
    await new ReflectionAgent({ name: "r", agent: worker() }).critique("draft", l);
    const messages = chatMessages(l);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.content).toBe("draft");
  });
});

const llmRoute = (router: RouterAgent, input: string, l: FakeLlm): Promise<string | null> =>
  (router as unknown as { llmRoute(i: string, c: FakeLlm): Promise<string | null> }).llmRoute(
    input,
    l,
  );

describe("TestTheRoutingCallIsNotStarvedOfTokens", () => {
  const capOf = async (config: RouterConfigInit = {}) => {
    const router = new RouterAgent({
      name: "r",
      instructions: "route",
      routes: [new Route({ agentName: "billing-agent", description: "Billing" })],
      routerConfig: new RouterConfig(config),
    });
    const l = llm("billing-agent");
    expect(await llmRoute(router, "refund me", l)).toBe("billing-agent");
    return maxTokens(l);
  };

  it("test_by_default_it_uses_the_normal_llm_default", async () => {
    expect(await capOf()).toBe(settings.defaultLlmMaxTokens);
  });

  it("test_a_cap_can_still_be_set", async () => {
    await fc.assert(
      fc.asyncProperty(cap, async (c) => {
        expect(await capOf({ routingMaxTokens: c })).toBe(c);
      }),
      runs,
    );
  });

  it("test_the_setting_is_serialised", () => {
    expect(new RouterConfig({ routingMaxTokens: 64 }).toDict().routing_max_tokens).toBe(64);
    expect(new RouterConfig().routingMaxTokens).toBeNull();
  });
});

const loop = (termination: TerminationConfigInit = {}) =>
  new LoopAgent({ name: "l", agent: worker(), termination: new TerminationConfig(termination) });

describe("TestTheLoopCompletionCheckIsNotStarvedOfTokens", () => {
  const capOf = async (config: TerminationConfigInit = {}) => {
    const l = llm("COMPLETE");
    const done = await loop(config).llmTerminationCheck(
      new AgentResponse({ content: "Paris." }),
      [{ iteration: 1, output: "Paris." }],
      l,
    );
    expect(done).toBe(true);
    return maxTokens(l);
  };

  it("test_by_default_it_uses_the_normal_llm_default", async () => {
    expect(await capOf()).toBe(settings.defaultLlmMaxTokens);
  });

  it("test_a_cap_can_still_be_set", async () => {
    await fc.assert(
      fc.asyncProperty(cap, async (c) => {
        expect(await capOf({ decisionMaxTokens: c })).toBe(c);
      }),
      runs,
    );
  });

  it("test_the_default_is_none", () => {
    expect(new TerminationConfig().decisionMaxTokens).toBeNull();
  });
});

describe("TestTheLoopCompletionCheckSeesTheTask", () => {
  it("test_execute_sends_the_original_task", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (task) => {
        fc.pre(task.length > 0);
        const l = llm("COMPLETE");
        await loop().execute(task, runnerOf("Paris is the capital of France."), ctx(), l);
        const prompt = promptOf(l);
        expect(prompt.includes(task)).toBe(true);
        expect(prompt.indexOf(task)).toBeLessThan(prompt.indexOf("Current output"));
      }),
      runs,
    );
  });

  it("test_a_later_iteration_still_judges_against_the_original_task", async () => {
    // Iteration 2's input is the refinement prompt; the check is shown what the user asked.
    const l = llm("CONTINUE", "COMPLETE");
    await loop().execute(
      "What is the capital of France?",
      runnerOf("Paris.", "Paris is the capital of France."),
      ctx(),
      l,
    );
    const taskBlock = promptOf(l, 1).split("Recent iterations")[0] as string;
    expect(taskBlock).toContain("What is the capital of France?");
    expect(taskBlock).not.toContain("Previous output");
  });

  it.each(["backend_error", "kill_switch"])(
    "test_the_system_one_fallbacks_send_the_task_too[%s]",
    async (path) => {
      // The loop's own spec, so nothing depends on SYSTEM_ONE_BACKEND; the check itself is stubbed.
      const l0 = loop({
        type: TerminationType.SYSTEM_ONE_CLASSIFIER,
        systemOneBackend: "openrouter:typesafe/jev-1.13",
      });
      overrideSettings({ systemOneDisabled: path === "kill_switch" });
      vi.spyOn(l0, "systemOneTerminationCheck").mockRejectedValue(
        new SystemOneError("backend down"),
      );
      const l = llm("COMPLETE");
      const done = await l0.checkTermination(
        new AgentResponse({ content: "Paris." }),
        1,
        [{ iteration: 1, input: "", output: "Paris." }],
        l,
        "What is the capital of France?",
      );
      expect(done).toBe(true);
      expect(promptOf(l)).toContain("What is the capital of France?");
    },
  );

  it("test_without_a_task_the_prompt_is_unchanged", async () => {
    const l = llm("COMPLETE");
    await loop().llmTerminationCheck(
      new AgentResponse({ content: "Paris." }),
      [{ iteration: 1, output: "Paris." }],
      l,
    );
    const prompt = promptOf(l);
    expect(prompt).not.toContain("Original task");
    expect(
      prompt.startsWith("Is the task complete? Respond with 'COMPLETE' if done, or 'CONTINUE'"),
    ).toBe(true);
  });
});

const router = () =>
  new RouterAgent({
    name: "r",
    instructions: "route",
    routes: [
      new Route({ agentName: "billing-agent", description: "Billing" }),
      new Route({ agentName: "technical-agent", description: "Technical issues" }),
    ],
  });
const routerLogs = () => logsOf("continuum.agent.workflow.router");

describe("TestAnEmptyRoutingReplyIsNotARoute", () => {
  it.each([
    ["empty", ""],
    ["whitespace", "   \n"],
    ["none", null],
  ] as const)("test_it_selects_no_route[%s]", async (_id, reply) => {
    expect(await llmRoute(router(), "my app crashes", llm(reply))).toBeNull();
  });

  it("test_it_is_logged", async () => {
    const logs = routerLogs();
    await llmRoute(router(), "my app crashes", llm(""));
    expect(logs.messages(WARNING).some((m) => m.includes("empty"))).toBe(true);
  });

  it.each([
    ["technical-agent-technical-agent", "technical-agent", "technical-agent"],
    ["billing-agent-billing-agent", "billing-agent", "billing-agent"],
    ["none-None", "none", null],
  ] as const)("test_real_answers_still_route[%s]", async (_id, reply, route) => {
    expect(await llmRoute(router(), "x", llm(reply))).toBe(route);
  });
});

describe("TestARouteIsSelectedOnlyByItsWholeName", () => {
  it.each(
    [
      ["Billing-Agent", "billing-agent"],
      ["**technical-agent**", "technical-agent"],
      ["`technical-agent`.", "technical-agent"],
      ['"technical-agent"', "technical-agent"],
      ["Agent name: technical-agent", "technical-agent"],
      ["technical-agent - handles crashes and errors", "technical-agent"],
    ].map(([r, x]) => [`${r}-${x}`, r, x]),
  )("test_formatting_around_one_whole_name_is_tolerated[%s]", async (_id, reply, route) => {
    expect(await llmRoute(router(), "x", llm(reply as string))).toBe(route);
  });

  it.each(
    [
      "agent",
      "technical",
      "billing",
      "technical-agents",
      "billing-agent or technical-agent",
      "None of these fit, maybe billing-agent",
      "I cannot decide.",
    ].map((r) => [r, r]),
  )("test_anything_else_selects_no_route[%s]", async (_id, reply) => {
    expect(await llmRoute(router(), "x", llm(reply as string))).toBeNull();
  });

  it.each(["technical", "billing-agent or technical-agent"].map((r) => [r, r]))(
    "test_an_unmatched_reply_is_logged[%s]",
    async (_id, reply) => {
      const logs = routerLogs();
      await llmRoute(router(), "x", llm(reply as string));
      expect(logs.messages(WARNING).length).toBeGreaterThan(0);
    },
  );

  it.each(["none", "None.", "None of these fit."].map((r) => [r, r]))(
    "test_a_plain_none_is_no_route_without_a_warning[%s]",
    async (_id, reply) => {
      const logs = routerLogs();
      expect(await llmRoute(router(), "x", llm(reply as string))).toBeNull();
      expect(logs.messages(WARNING)).toEqual([]);
    },
  );

  const twoRoutes = (second: string) =>
    new RouterAgent({
      name: "r",
      instructions: "route",
      routes: [
        new Route({ agentName: "billing", description: "Billing" }),
        new Route({ agentName: second, description: "Billing escalations" }),
      ],
    });

  it.each([
    ["billing-agent-billing-agent", "billing-agent", "billing-agent"],
    ["billing-billing", "billing", "billing"],
  ])("test_a_name_inside_a_longer_name_is_not_a_match[%s]", async (_id, reply, route) => {
    expect(await llmRoute(twoRoutes("billing-agent"), "x", llm(reply))).toBe(route);
  });

  it.each([
    ["billing agent-billing agent", "billing agent", "billing agent"],
    ["billing-billing", "billing", "billing"],
  ])("test_a_spaced_name_containing_another_route_is_one_match[%s]", async (_id, reply, route) => {
    // 'billing agent' contains the whole word 'billing', but names one route.
    expect(await llmRoute(twoRoutes("billing agent"), "x", llm(reply))).toBe(route);
  });
});

describe("TestTheLoopVerdictIsReadFromTheOpeningWord", () => {
  const stops = (reply: string) =>
    loop().llmTerminationCheck(
      new AgentResponse({ content: "x" }),
      [{ iteration: 1, output: "x" }],
      llm(reply),
    );
  const noise = fc.constantFrom("", "**", "> ", "- ", " \n", "# ", "`");

  it.each([
    "COMPLETE",
    "Complete.",
    "complete",
    "**COMPLETE**",
    "> COMPLETE",
    "COMPLETE - all five",
  ])("test_these_stop[%s]", async (reply) => {
    expect(await stops(reply)).toBe(true);
    await fc.assert(
      fc.asyncProperty(noise, async (pre) => {
        expect(await stops(`${pre}${reply}`)).toBe(true);
      }),
      runs,
    );
  });

  it.each([
    "INCOMPLETE",
    "Incomplete: 2 of 5 items",
    "NOT COMPLETE",
    "**Not complete**",
    "CONTINUE",
    "The task is not complete.",
    "COMPLETED? No.",
    "",
  ])("test_these_continue[%s]", async (reply) => {
    expect(await stops(reply)).toBe(false);
    await fc.assert(
      fc.asyncProperty(noise, async (pre) => {
        expect(await stops(`${pre}${reply}`)).toBe(false);
      }),
      runs,
    );
  });

  it("test_an_incomplete_verdict_keeps_the_loop_running", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (n) => {
        const runner = runnerOf(...Array.from({ length: n }, (_, k) => `item ${k}`));
        await loop({ maxIterations: n }).execute(
          "List five fruits.",
          runner,
          ctx(),
          llm("INCOMPLETE"),
        );
        expect(runner.runs).toHaveLength(n);
      }),
      runs,
    );
  });
});

describe("TestGenerateCritiquePromptIsNotStarvedOfTokens", () => {
  const capOf = async (maxTokensOpt?: number) => {
    const l = llm("Reply ONLY 'PASS' if ...");
    await generateCritiquePrompt(
      "Compare A and B.",
      l,
      maxTokensOpt === undefined ? {} : { maxTokens: maxTokensOpt },
    );
    return maxTokens(l);
  };

  it("test_by_default_it_uses_the_normal_llm_default", async () => {
    expect(await capOf()).toBe(settings.defaultLlmMaxTokens);
  });

  it("test_a_cap_can_still_be_set", async () => {
    await fc.assert(
      fc.asyncProperty(cap, async (c) => {
        expect(await capOf(c)).toBe(c);
      }),
      runs,
    );
  });
});
