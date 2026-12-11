// Ported from tests/unit/test_runner_user_id_sanitization.py @ continuum 2.1.0 (fa2f7de)
// user_id / conversation_id validation at AgentRunner._prepareRun (the SDK boundary): blank and
// invisible-only ids become null, invisible characters are stripped, clean ids pass unchanged and
// anything else rejects the run (never coerced, so two tenants cannot share a scope key).
import { ContextWindowManager } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { createRunContext, type PrepareRunResult, ResponseStatus } from "../../../src/index.js";
import { cleanId, makeAgent, makeRunner, runs } from "./runner-fakes.js";

// A run counts tokens; the first count parses a BPE rank table (about 2 s, over 30 s on a loaded
// runtime). Pay that one-time setup cost here, not inside the first property test.
beforeAll(
  () =>
    void new ContextWindowManager().countTokens(
      [{ role: "user", content: "warm" }],
      makeAgent().model,
    ),
  120_000,
);

const prepare = (o: Parameters<ReturnType<typeof makeRunner>["_prepareRun"]>[2]) =>
  makeRunner()._prepareRun(makeAgent(), "hello", o);

const blank = fc
  .array(fc.constantFrom(" ", "\t", "\n", "\r"), { minLength: 1, maxLength: 6 })
  .map((a) => a.join(""));
const invisible = fc
  .array(fc.constantFrom("​", "‌", "‍", "﻿"), { minLength: 1, maxLength: 4 })
  .map((a) => a.join(""));
/** A clean id with one invisible character inserted somewhere. */
const withInvisible = fc.tuple(cleanId, invisible, fc.nat()).map(([id, inv, at]) => {
  const i = at % (id.length + 1);
  return [id, id.slice(0, i) + inv + id.slice(i)] as const;
});
/** Two clean ids joined by a colon (the Redis key delimiter). */
const colonId = fc.tuple(cleanId, cleanId).map(([a, b]) => `${a}:${b}`);

function assertRejected(result: PrepareRunResult, field = "user_id"): void {
  expect(result.success).toBe(false);
  expect(result.errorResponse).not.toBeNull();
  expect(result.errorResponse?.status).toBe(ResponseStatus.ERROR);
  expect(result.errorResponse?.error ?? "").toContain(field);
}

describe("TestRunnerUserIdAccepted", () => {
  it("test_whitespace_only_user_id_becomes_none", async () => {
    await fc.assert(
      fc.asyncProperty(blank, async (uid) => {
        const result = await prepare({ userId: uid });
        expect(result.success).toBe(true);
        expect(result.context?.userId).toBeNull();
      }),
      runs,
    );
  });

  it("test_tab_newline_user_id_becomes_none", async () => {
    const result = await prepare({ userId: "\t\n" });
    expect(result.success).toBe(true);
    expect(result.context?.userId).toBeNull();
  });

  it("test_none_user_id_stays_none", async () => {
    const result = await prepare({ userId: null });
    expect(result.success).toBe(true);
    expect(result.context?.userId).toBeNull();
  });

  it("test_invisible_unicode_stripped", async () => {
    await fc.assert(
      fc.asyncProperty(withInvisible, async ([id, dirty]) => {
        const result = await prepare({ userId: dirty });
        expect(result.success).toBe(true);
        expect(result.context?.userId).toBe(id);
      }),
      runs,
    );
  });

  it("test_invisible_unicode_only_becomes_none", async () => {
    await fc.assert(
      fc.asyncProperty(invisible, async (uid) => {
        const result = await prepare({ userId: uid });
        expect(result.success).toBe(true);
        expect(result.context?.userId).toBeNull();
      }),
      runs,
    );
  });

  it("test_normal_user_id_passes_unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (uid) => {
        const result = await prepare({ userId: uid });
        expect(result.success).toBe(true);
        expect(result.context?.userId).toBe(uid);
      }),
      runs,
    );
  });

  it("test_email_style_user_id_passes", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, cleanId, async (local, domain) => {
        const uid = `${local}@${domain}.com`;
        const result = await prepare({ userId: uid });
        expect(result.success).toBe(true);
        expect(result.context?.userId).toBe(uid);
      }),
      runs,
    );
  });
});

describe("TestRunnerUserIdRejected", () => {
  it("test_colon_in_user_id_is_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(colonId, async (uid) => assertRejected(await prepare({ userId: uid }))),
      runs,
    );
  });

  it("test_session_key_hijack_attempt_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (victim) =>
        assertRejected(await prepare({ userId: `u:${victim}` })),
      ),
      runs,
    );
  });

  it("test_conv_key_hijack_attempt_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, cleanId, async (conv, victim) =>
        assertRejected(await prepare({ userId: `c:${conv}:u:${victim}` })),
      ),
      runs,
    );
  });

  it("test_over_length_user_id_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 129, max: 400 }), async (n) =>
        assertRejected(await prepare({ userId: "a".repeat(n) })),
      ),
      runs,
    );
  });

  it("test_sql_injection_chars_rejected", async () => {
    assertRejected(await prepare({ userId: "'; DROP TABLE sessions;--" }));
  });
});

describe("TestRunnerConversationIdValidation", () => {
  it("test_whitespace_conversation_id_becomes_none", async () => {
    await fc.assert(
      fc.asyncProperty(blank, async (cid) => {
        const result = await prepare({ conversationId: cid });
        expect(result.success).toBe(true);
        expect(result.context?.conversationId).toBeNull();
      }),
      runs,
    );
  });

  it("test_colon_in_conversation_id_is_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(colonId, async (cid) => {
        const result = await prepare({ conversationId: cid });
        expect(result.success).toBe(false);
        expect(result.errorResponse?.error ?? "").toContain("conversation_id");
      }),
      runs,
    );
  });

  it("test_normal_conversation_id_passes_unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (cid) => {
        const result = await prepare({ conversationId: cid });
        expect(result.success).toBe(true);
        expect(result.context?.conversationId).toBe(cid);
      }),
      runs,
    );
  });

  it("test_none_conversation_id_stays_none", async () => {
    const result = await prepare({ conversationId: null });
    expect(result.success).toBe(true);
    expect(result.context?.conversationId).toBeNull();
  });
});

describe("TestRunnerBothIdsTogether", () => {
  it("test_both_clean_pass_through", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, cleanId, async (uid, cid) => {
        const result = await prepare({ userId: uid, conversationId: cid });
        expect(result.context?.userId).toBe(uid);
        expect(result.context?.conversationId).toBe(cid);
      }),
      runs,
    );
  });

  it("test_both_with_colons_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(colonId, colonId, async (uid, cid) => {
        const result = await prepare({ userId: uid, conversationId: cid });
        expect(result.success).toBe(false);
      }),
      runs,
    );
  });

  it("test_whitespace_user_id_with_clean_conversation_id", async () => {
    await fc.assert(
      fc.asyncProperty(blank, cleanId, async (uid, cid) => {
        const result = await prepare({ userId: uid, conversationId: cid });
        expect(result.success).toBe(true);
        expect(result.context?.userId).toBeNull();
        expect(result.context?.conversationId).toBe(cid);
      }),
      runs,
    );
  });
});

describe("TestRunnerContextBypassClosed", () => {
  it("test_dirty_user_id_on_supplied_context_is_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, cleanId, async (victim, cid) => {
        // createRunContext does no validation: it stores the raw value.
        const context = createRunContext({ userId: `u:${victim}`, conversationId: cid });
        const result = await prepare({ context });
        expect(result.success).toBe(false);
        expect(result.errorResponse?.error ?? "").toContain("user_id");
      }),
      runs,
    );
  });

  it("test_dirty_conversation_id_on_supplied_context_is_rejected", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, colonId, async (uid, cid) => {
        const context = createRunContext({ userId: uid, conversationId: cid });
        const result = await prepare({ context });
        expect(result.success).toBe(false);
        expect(result.errorResponse?.error ?? "").toContain("conversation_id");
      }),
      runs,
    );
  });

  it("test_clean_supplied_context_passes_and_is_normalized", async () => {
    await fc.assert(
      fc.asyncProperty(withInvisible, cleanId, async ([id, dirty], cid) => {
        const context = createRunContext({ userId: dirty, conversationId: cid });
        const result = await prepare({ context });
        expect(result.success).toBe(true);
        expect(result.context?.userId).toBe(id); // invisible char stripped in place
        expect(result.context?.conversationId).toBe(cid);
      }),
      runs,
    );
  });
});
