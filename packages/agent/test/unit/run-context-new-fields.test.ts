// Ported from tests/unit/test_run_context_new_fields.py @ continuum 2.1.0 (fa2f7de)
//
// RunContext.conversationId / isHandoff and createRunContext. Ids are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createRunContext, PrepareRunResult, RunContext } from "../../src/index.js";

const id = fc.string({ minLength: 1, maxLength: 20 });
const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 50 });
};

describe("TestRunContextConversationId", () => {
  it("test_defaults_to_none", () => {
    expect(new RunContext({ runId: "r1" }).conversationId).toBeNull();
  });

  it("test_set_on_construction", () => {
    run(
      fc.property(id, (c) => {
        expect(new RunContext({ runId: "r1", conversationId: c }).conversationId).toBe(c);
      }),
    );
  });

  it("test_included_in_to_dict", () => {
    run(
      fc.property(id, (c) => {
        const d = new RunContext({ runId: "r1", conversationId: c }).toDict();
        expect(d.conversation_id).toBe(c);
      }),
    );
  });

  it("test_none_included_in_to_dict", () => {
    const d = new RunContext({ runId: "r1" }).toDict();
    expect(d).toHaveProperty("conversation_id");
    expect(d.conversation_id).toBeNull();
  });
});

describe("TestRunContextIsHandoff", () => {
  it("test_defaults_to_false", () => {
    expect(new RunContext({ runId: "r1" }).isHandoff).toBe(false);
  });

  it("test_set_true_on_construction", () => {
    expect(new RunContext({ runId: "r1", isHandoff: true }).isHandoff).toBe(true);
  });

  it("test_is_handoff_is_transient_flag", () => {
    const ctx = new RunContext({ runId: "r1", isHandoff: true });
    expect(ctx.isHandoff).toBe(true);
    const d = ctx.toDict();
    expect(d).toHaveProperty("conversation_id");
    expect(d).not.toHaveProperty("is_handoff");
  });
});

describe("TestCreateRunContext", () => {
  it("test_accepts_conversation_id", () => {
    run(
      fc.property(id, (c) => {
        expect(createRunContext({ conversationId: c }).conversationId).toBe(c);
      }),
    );
  });

  it("test_conversation_id_defaults_to_none", () => {
    expect(createRunContext().conversationId).toBeNull();
  });

  it("test_is_handoff_defaults_to_false", () => {
    expect(createRunContext().isHandoff).toBe(false);
  });

  it("test_all_fields_together", () => {
    run(
      fc.property(id, id, id, (s, c, u) => {
        const ctx = createRunContext({ sessionId: s, conversationId: c, userId: u });
        expect([ctx.sessionId, ctx.conversationId, ctx.userId]).toEqual([s, c, u]);
        expect(ctx.isHandoff).toBe(false);
      }),
    );
  });
});

describe("TestPrepareRunResultUserMessageIndex", () => {
  it("test_default_is_zero", () => {
    expect(new PrepareRunResult({ success: true }).userMessageIndex).toBe(0);
  });

  it("test_set_explicitly", () => {
    run(
      fc.property(fc.nat(), (n) => {
        const r = new PrepareRunResult({ success: true, userMessageIndex: n });
        expect(r.userMessageIndex).toBe(n);
      }),
    );
  });
});
