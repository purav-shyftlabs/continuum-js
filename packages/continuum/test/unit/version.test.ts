// Ported from tests/unit/test_version.py @ continuum 2.1.0 (fa2f7de)
// `__version__` comes from package.json through the build-time define (tsup; vitest.config.ts in tests),
// never a hardcoded string.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { __version__, VERSION } from "../../src/index.js";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  version: string;
};

describe("test_version", () => {
  it("test_version_matches_distribution_metadata", () => {
    expect(__version__).toBe(pkg.version);
    expect(VERSION).toBe(pkg.version);
  });

  it("test_version_is_not_a_placeholder", () => {
    expect(__version__).not.toBe("0.0.0+unknown");
    expect(__version__).toBeTruthy();
  });
});
