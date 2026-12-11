// Ported from tests/unit/agent/test_scanner_fail_closed.py @ continuum 2.1.0 (fa2f7de)
// A scanner that crashes must not become a scanner that approves (F11): prepareMessages throws
// InputBlockedError, and HandoffExecutor._scanHandoffPayload returns a reason (never throws).
// Inputs, failure messages and refusal reasons are generated.
import { InputBlockedError } from "@shyftlabs/continuum-core";
import { ContextWindowManager } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import type { InputScanner } from "../../../src/config.js";
import { HandoffExecutor } from "../../../src/execution/handoff-executor.js";
import { HandoffData } from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { builderAgent, makeBuilder, runs, words } from "./fakes.js";

// A run counts tokens; the first count parses a BPE rank table (about 2 s, over 30 s on a loaded
// runtime). Pay that one-time setup cost here, not inside the first property test.
beforeAll(
  () =>
    void new ContextWindowManager().countTokens(
      [{ role: "user", content: "warm" }],
      builderAgent().model,
    ),
  120_000,
);

const agent = (inputScanners: InputScanner[] = []) =>
  builderAgent({ inputScanners }, "x", "scanned-agent");

function prepare(a: ReturnType<typeof builderAgent>, text = "hello") {
  return makeBuilder().builder.prepareMessages(a, text, createRunContext());
}

/** A scanner that fails the way a real one does (a model or a remote call). */
function exploding(
  exc: Error = Object.assign(new Error("classifier backend unreachable"), { name: "RuntimeError" }),
): InputScanner {
  const scanner: InputScanner = () => {
    throw exc;
  };
  return Object.defineProperty(scanner, "name", { value: "exploding_scanner" });
}

const valueError = (msg: string) => Object.assign(new Error(msg), { name: "ValueError" });

function scan(target: ReturnType<typeof builderAgent>): string | null {
  const data = new HandoffData({
    handoffId: "h1",
    fromAgent: "agent-a",
    toAgent: "agent-b",
    reason: "handing over",
    context: "please continue",
    history: [],
  });
  return HandoffExecutor._scanHandoffPayload(target, data, [
    { role: "user", content: "the transferred turn" },
  ]);
}

async function blockedBy(p: Promise<unknown>): Promise<InputBlockedError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(InputBlockedError);
  return e as InputBlockedError;
}

describe("TestACrashingScannerBlocksTheInput", () => {
  it("test_a_raising_scanner_does_not_let_the_input_through", async () => {
    await blockedBy(prepare(agent([exploding()])));
  });

  it("test_the_error_carries_the_underlying_failure", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (msg) => {
        const e = await blockedBy(prepare(agent([exploding(valueError(msg))])));
        expect(String(e)).toContain("exploding_scanner");
        expect(String(e)).toContain(msg);
      }),
      runs,
    );
  });

  it("test_the_error_names_the_escape_hatch", async () => {
    const e = await blockedBy(prepare(agent([exploding()])));
    expect(String(e).toLowerCase()).toContain("true");
  });

  it("test_a_later_scanner_never_runs_after_one_crashes", async () => {
    const reached: string[] = [];
    const second: InputScanner = (text) => {
      reached.push(text);
      return [text, true, null];
    };
    await blockedBy(prepare(agent([exploding(), second])));
    expect(reached).toEqual([]);
  });
});

describe("TestWhatMustNotChange", () => {
  it("test_an_agent_with_no_scanners_is_untouched", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const [messages, index] = await prepare(agent(), text);
        expect(messages[index]?.content).toBe(text);
      }),
      runs,
    );
  });

  it("test_a_healthy_scanner_still_decides", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const seen: string[] = [];
        const scanner: InputScanner = (t) => {
          seen.push(t);
          return [t, true, null];
        };
        const [messages, index] = await prepare(agent([scanner]), text);
        expect(seen).toEqual([text]);
        expect(messages[index]?.content).toBe(text);
      }),
      runs,
    );
  });

  it("test_a_refusing_scanner_still_refuses_with_its_own_reason", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (reason) => {
        const blocker: InputScanner = (t) => [t, false, reason];
        const e = await blockedBy(prepare(agent([blocker])));
        expect(String(e)).toContain(reason);
      }),
      runs,
    );
  });

  it("test_a_scanner_may_still_rewrite_the_input", async () => {
    const redactor: InputScanner = (t) => [t.replace("hello", "[REDACTED]"), true, null];
    const [messages, index] = await prepare(agent([redactor]));
    expect(messages[index]?.content).toBe("[REDACTED]");
  });
});

describe("TestACrashingScannerBlocksTheHandoff", () => {
  it("test_a_raising_scanner_refuses_the_transfer", () => {
    expect(scan(agent([exploding()]))).not.toBeNull();
  });

  it("test_it_returns_a_reason_rather_than_raising", () => {
    expect(typeof scan(agent([exploding()]))).toBe("string");
  });

  it("test_the_reason_identifies_the_failed_scanner", () => {
    fc.assert(
      fc.property(words, (msg) => {
        const reason = scan(agent([exploding(valueError(msg))])) ?? "";
        expect(reason).toContain("exploding_scanner");
        expect(reason).toContain(msg);
      }),
      runs,
    );
  });

  it("test_a_healthy_scanner_still_allows_the_transfer", () => {
    expect(scan(agent([(t) => [t, true, null]]))).toBeNull();
  });

  it("test_a_refusing_scanner_still_refuses", () => {
    fc.assert(
      fc.property(words, (reason) => {
        expect(scan(agent([(t) => [t, false, reason]]))).toBe(reason);
      }),
      runs,
    );
  });

  it("test_an_agent_with_no_scanners_still_accepts_handoffs", () => {
    expect(scan(agent())).toBeNull();
  });
});
