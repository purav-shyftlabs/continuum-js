// Ported from tests/unit/llm/test_headroom_local_client.py @ continuum 2.1.0 (fa2f7de)
// Only the cases that hold without the Python library are ported (spec 03 section 5.2); the rest
// are dropped in conformance/parity/parity-exceptions.yaml.
import { SETTINGS_FIELDS } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  _INSTALL_HINT,
  _NullBackend,
  getHeadroomClient,
  HeadroomClient,
  LocalHeadroomClient,
  resetHeadroomCompressor,
} from "../../src/index.js";

const RUNS = { numRuns: 25 };

describe("TestMissingLibrary", () => {
  it("test_constructor_raises_actionable_error", () => {
    fc.assert(
      fc.property(
        fc.option(fc.double({ min: 0, max: 60, noNaN: true })),
        fc.boolean(),
        (t, pre) => {
          expect(
            () => new LocalHeadroomClient({ timeout: t ?? undefined, kompressPrewarm: pre }),
          ).toThrow(_INSTALL_HINT);
        },
      ),
      RUNS,
    );
    expect(_INSTALL_HINT).toContain("HEADROOM_MODE=endpoint");
  });
});

describe("TestFactory", () => {
  beforeEach(() => resetHeadroomCompressor());
  afterEach(() => resetHeadroomCompressor());

  it("test_endpoint_mode_builds_http_client", async () => {
    overrideSettings({ headroomMode: "endpoint" });
    const client = getHeadroomClient();
    expect(client).toBeInstanceOf(HeadroomClient);
    expect(getHeadroomClient()).toBe(client); // process-global
    await client.aclose();
  });

  it("test_default_mode_is_local", () => {
    expect(SETTINGS_FIELDS.headroom_mode[1]).toBe("local");
  });

  it("test_missing_library_fail_open_returns_passthrough_backend", async () => {
    overrideSettings({ headroomMode: "local", headroomFailOpen: true });
    const client = getHeadroomClient();
    expect(client).toBeInstanceOf(_NullBackend);
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ role: fc.constantFrom("user", "tool"), content: fc.string() })),
        async (msgs) => {
          const [out, stats, hashes] = await client.compress(msgs, "gpt-4o");
          expect(out).toBe(msgs); // unchanged: no compression
          expect(stats.tokensSaved).toBe(0);
          expect(hashes).toEqual([]);
        },
      ),
      RUNS,
    );
    await expect(client.retrieve("f".repeat(24))).rejects.toMatchObject({ name: "KeyError" });
  });

  it("test_missing_library_fail_closed_raises", () => {
    overrideSettings({ headroomMode: "local", headroomFailOpen: false });
    expect(() => getHeadroomClient()).toThrow(_INSTALL_HINT);
  });
});
