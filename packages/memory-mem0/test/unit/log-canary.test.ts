// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
//
// The mem0 cases of TestCredentialsNeverReachTheLog: mem0's config embeds live provider API keys, so
// the provider masks it before logging. Keys and configs are generated.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { _loggableConfig } from "../../src/index.js";

const runs = { numRuns: 25 };
// Distinctive and long enough that redaction treats it as a secret, like Python's FAKE_KEY.
const fakeKey = fc
  .stringMatching(/^[A-Za-z0-9]{8,24}$/)
  .map((s) => `sk-svcacct-ZZQX-FAKE-KEY-${s}-NEVER-LOG-ME`);
const name = fc.stringMatching(/^[a-z][a-z0-9.-]{2,20}$/);

describe("TestCredentialsNeverReachTheLog", () => {
  it("test_the_mem0_config_is_masked_before_logging", () => {
    overrideSettings({ logPromptContent: false });
    fc.assert(
      fc.property(fakeKey, name, name, (key, llm, model) => {
        const config = {
          version: "v1.1",
          llm: { provider: llm, config: { model, api_key: key } },
          embedder: { provider: "openai", config: { api_key: key } },
        };
        expect(JSON.stringify(_loggableConfig(config))).not.toContain(key);
      }),
      runs,
    );
  });

  it("test_the_useful_parts_survive", () => {
    // Masking must not cost the diagnostic: which provider and model is why the line exists.
    fc.assert(
      fc.property(fakeKey, name, name, (key, llm, model) => {
        const rendered = JSON.stringify(
          _loggableConfig({ llm: { provider: llm, config: { model, api_key: key } } }),
        );
        expect(rendered).toContain(llm);
        expect(rendered).toContain(model);
      }),
      runs,
    );
  });

  it("test_it_is_not_governed_by_LOG_PROMPT_CONTENT", () => {
    // A credential is not a debugging convenience: content logging must not turn keys back on.
    overrideSettings({ logPromptContent: true });
    fc.assert(
      fc.property(fakeKey, (key) => {
        const config = { embedder: { config: { api_key: key } } };
        expect(JSON.stringify(_loggableConfig(config))).not.toContain(key);
      }),
      runs,
    );
  });
});
