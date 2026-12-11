// Ported from playground/data-label-clinic/test_server_trust.py @ continuum 2.1.0 (fa2f7de)
// The F7 half of test_server_trust.py (the human-in-the-loop approval gate) and the page-script
// guard; the F3 classes are in server-trust.test.ts. Every failure path must deny.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolApprovalRequest } from "@shyftlabs/continuum-agent";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  answerQueued,
  pendingApprovals,
  queueApprovalHandler,
  queuedApprovals,
  submitDecision,
  uiApprovalHandler,
} from "../src/approval-ui.ts";
import {
  APPROVAL_TOOL,
  alwaysDeny,
  approvalTimeout,
  autoApprove,
  buildApprovalHandler,
  buildApprovalTools,
} from "../src/config.ts";
import { pageSource, source } from "./helpers.ts";

const request = (args: Record<string, unknown> = {}, labels: string[] = [], tool = APPROVAL_TOOL) =>
  new ToolApprovalRequest({
    toolName: tool,
    arguments: args,
    agentName: "clinic",
    dataLabels: new Set(labels),
  });
const drugs = fc.array(fc.stringMatching(/^[a-z]{3,12}$/), { minLength: 1, maxLength: 4 });

describe("TestApprovalModes", () => {
  const build = (mode: string) => vi.stubEnv("CLINIC_APPROVAL", mode);

  it("test_off_declares_no_tools", () => {
    build("off");
    expect(buildApprovalTools()).toEqual(new Set());
    expect(buildApprovalHandler()).toBeNull();
  });

  it("test_auto_declares_the_gated_tool", () => {
    build("auto");
    expect(buildApprovalTools().has(APPROVAL_TOOL)).toBe(true);
    expect(buildApprovalHandler()).not.toBeNull();
  });

  it("test_auto_approves_without_a_person", async () => {
    build("auto");
    const decision = await buildApprovalHandler()?.(
      request({ medications: ["metformin", "lisinopril"] }),
    );
    expect(decision?.approved).toBe(true);
  });

  it("test_deny_refuses_and_says_why", async () => {
    build("deny");
    const decision = await buildApprovalHandler()?.(request());
    expect(decision?.approved).toBe(false);
    expect(decision?.reason).toBeTruthy();
  });

  it("test_ask_wires_the_ui_handler", () => {
    build("ask");
    expect(buildApprovalTools().has(APPROVAL_TOOL)).toBe(true);
    expect(buildApprovalHandler()).toBe(uiApprovalHandler);
  });

  it("test_an_unknown_mode_gates_nothing_rather_than_guessing", () => {
    fc.assert(
      fc.property(
        fc
          .stringMatching(/^[a-z]{1,8}$/)
          .filter((m) => !["auto", "deny", "ask", "queue", "temporal"].includes(m)),
        (mode) => {
          build(mode);
          expect(buildApprovalTools()).toEqual(new Set());
        },
      ),
      { numRuns: 30 },
    );
  });

  it("test_temporal_declares_the_gated_tool", () => {
    build("temporal");
    expect(buildApprovalTools().has(APPROVAL_TOOL)).toBe(true);
    expect(buildApprovalHandler()).not.toBeNull();
  });

  it("test_temporal_wires_the_self_resolving_handler", async () => {
    // Not a clinic handler: the SDK's, which finds its own workflow from the activity context.
    build("temporal");
    const handler = buildApprovalHandler();
    expect([autoApprove, alwaysDeny, uiApprovalHandler, queueApprovalHandler]).not.toContain(
      handler,
    );
    const decision = await handler?.(request());
    expect(decision?.reason).toContain("not inside a Temporal activity");
  });

  it("test_temporal_outside_a_workflow_defers_rather_than_approving", async () => {
    build("temporal");
    const decision = await buildApprovalHandler()?.(request());
    expect(decision?.approved).toBe(false);
    expect(decision?.deferred).toBe(true);
  });

  it("test_the_temporal_timeout_is_not_the_http_one", () => {
    build("temporal");
    vi.stubEnv("CLINIC_APPROVAL_TIMEOUT", undefined);
    expect(approvalTimeout()).toBeGreaterThanOrEqual(300);
  });

  it("test_the_timeout_is_switchable_and_defaults_http_safe", () => {
    build("off");
    vi.stubEnv("CLINIC_APPROVAL_TIMEOUT", undefined);
    expect(approvalTimeout()).toBeGreaterThan(0);
    expect(approvalTimeout()).toBeLessThanOrEqual(60);
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 600 }), (n) => {
        vi.stubEnv("CLINIC_APPROVAL_TIMEOUT", String(n));
        expect(approvalTimeout()).toBe(n);
      }),
      { numRuns: 20 },
    );
    vi.stubEnv("CLINIC_APPROVAL_TIMEOUT", "not-a-number");
    expect(approvalTimeout()).toBe(30.0);
  });
});

describe("TestTheUiApprovalHandler", () => {
  it("test_a_pending_prompt_carries_the_arguments", async () => {
    const args = { medications: ["metformin", "lisinopril"] };
    const task = uiApprovalHandler(request(args, ["external"], "pharmacy__check_interactions"));
    const pending = pendingApprovals();
    expect(pending).toHaveLength(1);
    // A reviewer shown only a tool name is approving the name.
    expect(pending[0]?.arguments).toEqual(args);
    expect(pending[0]?.data_labels).toEqual(["external"]);
    expect(submitDecision(pending[0]?.request_id as string, true, "tom")).toBe(true);
    const decision = await task;
    expect(decision.approved).toBe(true);
    expect(decision.reviewer).toBe("tom");
  });

  it("test_answering_twice_is_refused", async () => {
    const task = uiApprovalHandler(request({}, [], "t"));
    const rid = pendingApprovals()[0]?.request_id as string;
    expect(submitDecision(rid, true)).toBe(true);
    await task;
    expect(submitDecision(rid, false), "a resolved prompt was answered again").toBe(false);
  });

  it("test_an_abandoned_prompt_does_not_linger", async () => {
    // The SDK aborts the handler's signal when approval_timeout fires (Python cancels the task).
    const controller = new AbortController();
    const task = uiApprovalHandler(request({}, [], "t"), controller.signal);
    expect(pendingApprovals().length).toBeGreaterThan(0);
    controller.abort();
    await expect(task).rejects.toBeDefined();
    expect(pendingApprovals()).toEqual([]);
  });

  it("test_deciding_an_unknown_id_is_reported_not_raised", () => {
    expect(submitDecision("no-such-id", true)).toBe(false);
  });
});

describe("TestTheAgentDeclaresApproval", () => {
  it("test_the_agent_passes_all_three_fields", () => {
    const src = source("src/agent.ts");
    expect(src).toContain("toolApproval:");
    expect(src).toContain("approvalHandler:");
    expect(src).toContain("approvalTimeout:");
  });

  it("test_an_approval_denial_reaches_the_glassbox", () => {
    expect(source("src/agent.ts")).toContain("APPROVAL DENIED");
  });
});

describe("TestQueueMode", () => {
  const cfg = () => vi.stubEnv("CLINIC_APPROVAL", "queue");
  const handler = () => {
    cfg();
    return buildApprovalHandler() as typeof queueApprovalHandler;
  };
  const keyFor = (args: Record<string, unknown>) =>
    queuedApprovals().find((q) => JSON.stringify(q.arguments) === JSON.stringify(args))?.key;

  it("test_queue_declares_the_gated_tool", () => {
    cfg();
    expect(buildApprovalTools().has(APPROVAL_TOOL)).toBe(true);
  });

  it("test_the_first_ask_defers_rather_than_refusing", async () => {
    const d = await handler()(request({ medications: ["a", "b"] }));
    expect(d.deferred, "a queued call must be pending, not refused").toBe(true);
    expect(d.approved).toBe(false);
  });

  it("test_a_later_ask_acts_on_the_answer", async () => {
    // Keyed on (tool, arguments): the second turn is a different run asking the same question.
    await fc.assert(
      fc.asyncProperty(drugs, async (medications) => {
        const args = { medications: [...medications, "resume"] };
        const h = handler();
        expect((await h(request(args))).deferred).toBe(true);
        const key = keyFor(args);
        expect(key, "the call was not parked for a reviewer").toBeDefined();
        expect(answerQueued(key as string, true, "tom")).toBe(true);
        const second = await h(request(args));
        expect(second.approved).toBe(true);
        expect(second.reviewer).toBe("tom");
      }),
      { numRuns: 20 },
    );
  });

  it("test_an_answer_authorises_one_execution_not_a_standing_permit", async () => {
    const h = handler();
    const args = { medications: ["x"] };
    await h(request(args));
    answerQueued(keyFor(args) as string, true);
    expect((await h(request(args))).approved).toBe(true);
    // asking a third time starts over
    expect((await h(request(args))).deferred).toBe(true);
  });

  it("test_a_refusal_from_the_queue_is_a_refusal_not_a_deferral", async () => {
    const h = handler();
    const args = { medications: ["y"] };
    await h(request(args));
    answerQueued(keyFor(args) as string, false, "bob");
    const d = await h(request(args));
    expect(d.approved).toBe(false);
    expect(d.deferred, "a declined queued call is refused, not still pending").toBe(false);
  });

  it("test_answering_an_unknown_key_is_reported_not_raised", () => {
    cfg();
    expect(answerQueued("no-such-key", true)).toBe(false);
  });

  it("test_a_deferral_reaches_the_glassbox", () => {
    expect(source("src/agent.ts")).toContain("APPROVAL PENDING");
  });
});

describe("TestThePageScriptParses", () => {
  // Checked on the page a browser receives (public/index.html, extracted from the RENDERED
  // web.HTML_PAGE), not on web.py's source: a `\\'` in Python source renders as a bare quote.
  const blocks = () =>
    [...pageSource().matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] as string);

  it("test_the_rendered_page_script_is_valid_javascript", () => {
    expect(blocks().length, "no inline script found").toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), "clinic-page-"));
    try {
      const path = join(dir, "page.js");
      writeFileSync(path, blocks().join("\n"));
      expect(() =>
        execFileSync(process.execPath, ["--check", path], { stdio: "pipe" }),
      ).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("test_no_escaped_quotes_survive_into_the_rendered_script", () => {
    const offenders = blocks()
      .join("\n")
      .split("\n")
      .filter((ln) => /onclick="[^"]*''/.test(ln))
      .map((ln) => ln.trim());
    expect(offenders, "a Python-escaped quote leaked through").toEqual([]);
  });
});
