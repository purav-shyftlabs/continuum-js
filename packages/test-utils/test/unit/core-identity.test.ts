// test-utils and any consumer must see the same @shyftlabs/continuum-core module (one settings singleton, one
// logger registry), or overrideSettings and captureLogs would not reach code in other packages.
import * as core from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { captureLogs } from "../../src/logs.js";
import * as pending from "../../src/pending.js";
import { overrideSettings } from "../../src/settings.js";

const names = fc.sample(fc.stringMatching(/^continuum(\.[a-z_]{1,8}){0,3}$/), 20);
const messages = fc.sample(fc.string({ maxLength: 40 }), 20);

describe("@shyftlabs/continuum-core identity", () => {
  it("shares the settings singleton and LogRecord class", () => {
    expect(pending.settings).toBe(core.settings);
    expect(pending.LogRecord).toBe(core.LogRecord);
  });

  it.for(names)("getLogger(%s) is the same logger", (name) => {
    expect(pending.getLogger(name)).toBe(core.getLogger(name));
  });

  it.for(messages)("captureLogs sees records logged through @shyftlabs/continuum-core", (msg) => {
    const logs = captureLogs();
    core.getLogger("continuum.identity").info("%s", msg);
    expect(logs.records.map((r) => r.getMessage())).toContain(msg);
  });

  it.for(messages)("overrideSettings reaches @shyftlabs/continuum-core's settings", (msg) => {
    overrideSettings({ logLevel: msg });
    expect(core.settings.logLevel).toBe(msg);
  });
});
