// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
//
// The handoff canary: the handoff tool's "reason" argument is written by the model about the user's
// request -- free text, despite a key name that reads like a label -- so it never reaches a log line.
import {
  assertClean,
  CANARY,
  captureLogs,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, it } from "vitest";
import { BaseAgent } from "../../src/base.js";
import { HandoffManager } from "../../src/handoff/index.js";

describe("TestHandoffReason", () => {
  it("test_the_model_s_reason_is_not_logged", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.string(), async (before, after) => {
        overrideSettings({ logPromptContent: false });
        const logged = captureLogs();
        await new HandoffManager().prepareHandoff({
          fromAgent: new BaseAgent({ name: "front", instructions: "route" }),
          toAgent: new BaseAgent({ name: "back", instructions: "work" }),
          reason: `${before}${CANARY}${after}`,
          messages: [{ role: "user", content: "hi" }],
        });
        assertClean(logged.text(), "handoff.manager.prepare_handoff(reason)");
      }),
      { numRuns: 10 },
    );
  });
});
