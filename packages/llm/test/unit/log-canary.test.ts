// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
//
// The llm-client canaries: no LLM-client path may put the user's words into a log line.
import {
  assertClean,
  CANARY,
  captureLogs,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import { describe, it } from "vitest";
import { LLMClient } from "../../src/client.js";
import { LLMConfig } from "../../src/config.js";
import { fakeSessionClient, useSessionClient } from "./client-fakes.js";

describe("TestJsonModeWarning", () => {
  it("test_the_answer_does_not_ride_in_extra", () => {
    overrideSettings({ logPromptContent: false });
    const logged = captureLogs();
    const client = new LLMClient({ config: new LLMConfig({ model: "m" }), enableLangfuse: false });
    client.validateJsonResponse(
      `Sure! ${CANARY} is what you asked for.`,
      new LLMConfig({ model: "m", jsonMode: true }),
    );
    assertClean(logged.text(), "llm.client._validate_json_response");
  });
});

describe("TestLLMClientSessionId", () => {
  it("test_loading_history_does_not_log_the_session_id", async () => {
    overrideSettings({ logPromptContent: false, sessionIdSecret: "0123456789abcdef".repeat(4) });
    const logged = captureLogs();
    useSessionClient(fakeSessionClient([{ role: "user", content: "earlier" }]));
    const client = new LLMClient({
      config: new LLMConfig({ model: "nonexistent-model-xyz" }),
      enableLangfuse: false,
    });
    // The provider call after the history load is expected to fail; the line under test has
    // already been emitted by then.
    await client
      .chat([{ role: "user", content: "hi" }], { sessionId: `u:${CANARY}`, autoSession: true })
      .catch(() => undefined);
    assertClean(logged.text(), "llm.client history load");
  });
});
