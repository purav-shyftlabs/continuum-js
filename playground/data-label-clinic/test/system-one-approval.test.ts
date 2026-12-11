// Ported from playground/data-label-clinic/test_system_one_approval.py @ continuum 2.1.0 (fa2f7de)
// System One (Jev) tool approval in the clinic, behind a header toggle: offered only when
// SYSTEM_ONE_BACKEND names a backend, off by default. With it on, a gated call goes to
// systemOneApprovalHandler first (rule 2: the tool is eligible; rule 1: the run carries no data
// label) and only a call scored below P(risky) 0.1 is auto-approved; the rest go to the person
// CLINIC_APPROVAL names. Module state is read at call time, so no reload is needed (Python's
// `_load` only avoided bare-name collisions).
import { ToolApprovalDecision, ToolApprovalRequest } from "@shyftlabs/continuum-agent";
import { settings } from "@shyftlabs/continuum-core";
import { getContainer, resetContainer } from "@shyftlabs/continuum-runtime";
import { clearClassifierCache, SystemOneNotConfiguredError } from "@shyftlabs/continuum-system-one";
import { FakeClassifier, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClinicAgent } from "../src/agent.ts";
import { uiApprovalHandler } from "../src/approval-ui.ts";
import {
  buildApprovalHandler,
  buildPolicyStore,
  buildSystemOneApprovalHandler,
  defaultConfig,
  PHI,
  systemOneEscalationTarget,
  systemOneStatus,
} from "../src/config.ts";
import { ChatRequest, chat, index, state, status } from "../src/web.ts";

const JEV = "openrouter:typesafe/jev-1.13";
const JEV_RESOURCE = "system_one:remote:openrouter:typesafe/jev-1.13";
const AGENT = "clinic-intake-assistant";
const GATED = ["pharmacy__check_interactions", "clinic__send_referral_email"];

/** SYSTEM_ONE_BACKEND as .env sets it; null means unset (Python's `backend` fixture). */
function backend(spec: string | null): void {
  overrideSettings({ systemOneBackend: spec, openrouterApiKey: "test-key" });
  resetContainer();
  clearClassifierCache();
}
beforeEach(() => {
  overrideSettings({ systemOneDisabled: false });
  vi.stubEnv("CLINIC_APPROVAL", undefined);
  backend(null);
});
afterEach(() => {
  clearClassifierCache();
  resetContainer();
  state.agent = null;
  state.initError = null;
});

/** A scripted backend in the container, scoring every call `pRisky`. */
function jev(pRisky: number): FakeClassifier {
  const fake = new FakeClassifier({ answer: () => ({ true: pRisky, false: 1 - pRisky }) });
  getContainer().setSystemOneClassifier(fake as never);
  return fake;
}

const request = (tool = "pharmacy__check_interactions", labels: string[] = []) =>
  new ToolApprovalRequest({
    toolName: tool,
    arguments: { medications: ["warfarin", "ibuprofen"] },
    agentName: AGENT,
    runId: "r",
    dataLabels: new Set(labels),
  });
const person = (decision?: ToolApprovalDecision) =>
  vi.fn(
    async (_r: ToolApprovalRequest) => decision ?? new ToolApprovalDecision({ approved: false }),
  );

describe("TestAvailability", () => {
  it("test_without_a_backend_it_is_not_offered", () => {
    expect(systemOneStatus().configured).toBe(false);
  });

  it("test_with_a_backend_it_is", () => {
    backend(JEV);
    const st = systemOneStatus();
    expect(st.configured).toBe(true);
    expect(st.backend).toBe(JEV);
  });

  it("test_a_backend_without_its_key_is_not_ready", () => {
    backend(JEV);
    overrideSettings({ openrouterApiKey: null });
    const st = systemOneStatus();
    expect(st.ready).toBe(false);
    expect(st.problem).toContain("OPENROUTER_API_KEY");
  });

  it("test_a_backend_with_its_key_is_ready", () => {
    backend(JEV);
    const st = systemOneStatus();
    expect(st.ready).toBe(true);
    expect(st.problem).toBeNull();
  });

  it("test_without_a_backend_it_is_not_ready", () => {
    const st = systemOneStatus();
    expect(st.ready).toBe(false);
    expect(st.problem).toContain("SYSTEM_ONE_BACKEND");
  });

  it("test_the_handler_cannot_be_built_without_a_backend", () => {
    expect(() => buildSystemOneApprovalHandler()).toThrow(SystemOneNotConfiguredError);
  });
});

describe("TestThePolicyLetsJevBeReached", () => {
  it("test_the_exact_backend_resource_is_allowed_for_a_clean_run", () => {
    backend(JEV);
    expect(buildPolicyStore().check([AGENT], JEV_RESOURCE).allowed).toBe(true);
  });

  it("test_without_a_backend_nothing_system_one_is_allowed", () => {
    expect(buildPolicyStore().check([AGENT], JEV_RESOURCE).allowed).toBe(false);
  });

  it("test_no_other_system_one_resource_is_allowed", () => {
    // The clinic names resources exactly, never by glob.
    backend(JEV);
    const store = buildPolicyStore();
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z:/._-]{1,24}$/), (tail) => {
        const resource = `system_one:remote:${tail}`;
        fc.pre(resource !== JEV_RESOURCE);
        expect(store.check([AGENT], resource).allowed).toBe(false);
      }),
      { numRuns: 50 },
    );
    expect(store.check([AGENT], "system_one:remote:jev:jev-latest").allowed).toBe(false);
  });

  it("test_a_phi_run_is_denied_every_system_one_resource", () => {
    backend(JEV);
    expect(buildPolicyStore().check([AGENT, PHI], JEV_RESOURCE).allowed).toBe(false);
  });
});

describe("TestTheApprovalHandler", () => {
  const handler = (escalateTo: ReturnType<typeof person>) =>
    buildSystemOneApprovalHandler(escalateTo);

  it("test_a_low_risk_clean_call_is_auto_approved_by_jev", async () => {
    backend(JEV);
    jev(0.04);
    const p = person();
    const decision = await handler(p)(request());
    expect(decision.approved).toBe(true);
    expect(decision.reviewer?.startsWith("system_one:")).toBe(true);
    expect(p).not.toHaveBeenCalled();
  });

  it("test_a_risky_call_goes_to_the_person", async () => {
    backend(JEV);
    jev(0.9);
    const p = person(new ToolApprovalDecision({ approved: false, reviewer: "ui" }));
    const decision = await handler(p)(request("clinic__send_referral_email"));
    expect(p).toHaveBeenCalledOnce();
    expect(decision.reviewer).toBe("ui");
  });

  it("test_a_phi_run_goes_to_the_person_and_jev_is_never_asked", async () => {
    backend(JEV);
    const fake = jev(0.01);
    const p = person(new ToolApprovalDecision({ approved: true, reviewer: "ui" }));
    await handler(p)(request("pharmacy__check_interactions", [PHI]));
    expect(p).toHaveBeenCalledOnce();
    expect(fake.calls, "PHI must not reach Jev").toEqual([]);
  });

  it("test_both_gated_tools_are_eligible", async () => {
    backend(JEV);
    jev(0.04);
    for (const tool of GATED) {
      expect((await handler(person())(request(tool))).approved, tool).toBe(true);
    }
  });

  it("test_the_person_is_the_one_clinic_approval_names", () => {
    backend(JEV);
    vi.stubEnv("CLINIC_APPROVAL", "deny");
    expect(systemOneEscalationTarget()).toBe(buildApprovalHandler());
  });

  it("test_with_clinic_approval_off_the_person_is_the_browser_prompt", () => {
    backend(JEV);
    const target = systemOneEscalationTarget();
    expect(target).toBe(uiApprovalHandler);
    expect(target.name).toBe("uiApprovalHandler");
  });
});

/** A ClinicAgent without initialize(), its live agent a stand-in (Python's MagicMock). */
function agent(): ClinicAgent {
  const clinic = Object.create(ClinicAgent.prototype) as ClinicAgent;
  clinic.config = defaultConfig;
  clinic._agent = {
    config: {
      toolApproval: new Set(["pharmacy__check_interactions"]),
      approvalHandler: "the CLINIC_APPROVAL handler",
      outputScanners: [],
    },
  } as never;
  clinic._systemOneHandler = "the system one handler";
  return clinic;
}
const live = (c: ClinicAgent) =>
  c._agent.config as unknown as { toolApproval: Set<string>; approvalHandler: unknown };

describe("TestTheToggleOnTheAgent", () => {
  it("test_on_gates_both_tools_through_system_one", () => {
    backend(JEV);
    const clinic = agent();
    clinic._applySystemOne(true);
    for (const tool of GATED) expect(live(clinic).toolApproval.has(tool)).toBe(true);
    expect(live(clinic).approvalHandler).toBe("the system one handler");
  });

  it("test_off_restores_exactly_what_clinic_approval_set", () => {
    backend(JEV);
    const clinic = agent();
    clinic._applySystemOne(true);
    clinic._applySystemOne(false);
    expect(live(clinic).toolApproval).toEqual(new Set(["pharmacy__check_interactions"]));
    expect(live(clinic).approvalHandler).toBe("the CLINIC_APPROVAL handler");
  });

  it("test_the_turns_decisions_reach_the_gate_panel", () => {
    backend(JEV);
    const lines = agent()._systemOneEvents([
      "Tool 'pharmacy__check_interactions' auto-approved by system_one:openrouter:typesafe/jev-1.13 (P(risky)=0.040 < 0.1)",
      "Tool 'pharmacy__check_interactions' escalated: the run carries data label(s) ['phi']",
      "unrelated line",
    ]);
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => l.startsWith("🤖 SYSTEM ONE"))).toBe(true);
    expect(lines[0]).toContain("auto-approved");
    expect(lines[1]).toContain("data label(s) ['phi']");
  });

  it("test_the_kill_switch_is_said", () => {
    backend(JEV);
    overrideSettings({ systemOneDisabled: true });
    expect(settings.systemOneDisabled).toBe(true);
    expect(
      agent()
        ._systemOneEvents([])
        .some((l) => l.includes("SYSTEM_ONE_DISABLED")),
    ).toBe(true);
  });
});

/** A web agent whose chat must never run (the refusal comes first). */
const refusingAgent = () =>
  ({
    _initialized: true,
    chat: vi.fn(async () => {
      throw new Error("must not run");
    }),
  }) as never;

describe("TestTheWebUI", () => {
  it("test_the_request_carries_the_toggle_off_by_default", () => {
    expect(ChatRequest.parse({ message: "hi" }).system_one).toBe(false);
  });

  it("test_the_toggle_is_offered_with_the_backend_named", () => {
    backend(JEV);
    const page = index();
    expect(page).toContain('id="s1-toggle"');
    expect(page).toContain(JEV);
    expect(page).not.toContain('id="s1-toggle" disabled');
  });

  it("test_without_a_backend_it_is_shown_disabled", () => {
    const page = index();
    expect(page).toContain('id="s1-toggle" disabled');
    expect(page).toContain("SYSTEM_ONE_BACKEND");
  });

  it("test_without_the_key_it_is_shown_disabled_naming_the_key", () => {
    backend(JEV);
    overrideSettings({ openrouterApiKey: null });
    const page = index();
    expect(page).toContain('id="s1-toggle" disabled');
    expect(page).toContain("OPENROUTER_API_KEY");
  });

  it("test_chat_refuses_it_without_the_key", async () => {
    backend(JEV);
    overrideSettings({ openrouterApiKey: null });
    state.agent = refusingAgent();
    const out = await chat(ChatRequest.parse({ message: "hi", system_one: true }));
    expect(out.response).toContain("OPENROUTER_API_KEY");
  });

  it("test_there_is_a_chip_for_a_risky_clean_call", () => {
    expect(index()).toContain("Email our clinic hours to my.friend@gmail.com");
  });

  it("test_chat_refuses_it_without_a_backend", async () => {
    state.agent = refusingAgent();
    const out = await chat(ChatRequest.parse({ message: "hi", system_one: true }));
    expect(out.response).toContain("SYSTEM_ONE_BACKEND");
  });

  it("test_status_reports_it", () => {
    backend(JEV);
    state.agent = null;
    expect(status().system_one.configured).toBe(true);
  });
});
