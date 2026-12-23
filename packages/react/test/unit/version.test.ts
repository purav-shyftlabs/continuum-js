// TS-only (the react package has no Python counterpart): as tests/unit/test_version.py, VERSION
// comes from package.json via the build, never hardcoded.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const pkgDir = fileURLToPath(new URL("../../", import.meta.url));
const dist = `${pkgDir}dist/`;
const pkg = JSON.parse(readFileSync(`${pkgDir}package.json`, "utf8")) as { version: string };

describe("test_version", () => {
  beforeAll(() => {
    // Build only when dist/ is missing: CI builds first, and 10 parallel tsup+dts builds time out.
    if (!existsSync(`${dist}index.js`) || !existsSync(`${dist}index.cjs`)) {
      execFileSync("pnpm", ["run", "build"], { cwd: pkgDir, stdio: "ignore" });
    }
  }, 120_000);

  it("test_esm_version_matches_package_json", async () => {
    const esm: { VERSION: string } = await import(`${dist}index.js`);
    expect(esm.VERSION).toBe(pkg.version);
  });

  it("test_cjs_version_matches_package_json", () => {
    const cjs = createRequire(import.meta.url)(`${dist}index.cjs`) as { VERSION: string };
    expect(cjs.VERSION).toBe(pkg.version);
  });

  it("the source VERSION is the injected package version", async () => {
    const { VERSION } = await import("../../src/version.js");
    expect(VERSION).toBe(pkg.version);
  });

  it.runIf(process.env.CONTINUUM_RELEASE === "1")("test_version_is_not_placeholder", () => {
    expect(pkg.version).not.toBe("0.0.0");
  });
});
