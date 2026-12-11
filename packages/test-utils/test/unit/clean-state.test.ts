import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createClassifier,
  registerBackend,
  resolveClassifier,
} from "@shyftlabs/continuum-system-one";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { getContainer, settings } from "../../src/pending.js";
import { useCleanSystemOneState } from "../../src/system-one/clean-state.js";
import { FakeClassifier } from "../../src/system-one/fake-classifier.js";

const dirty = fc.sample(
  fc.record({
    backend: fc.string(),
    disabled: fc.constant(true),
    cached: fc.uniqueArray(fc.stringMatching(/^p[a-z]{1,6}$/), { minLength: 1 }),
  }),
  20,
);

describe("useCleanSystemOneState", () => {
  useCleanSystemOneState();

  it.for(dirty)("each test starts clean even after the previous one dirtied everything", (d) => {
    expect(settings.systemOneBackend).toBeNull();
    expect(settings.systemOneDisabled).toBe(false);
    // Registrations and cached instances from the previous test are gone.
    for (const p of dirty.flatMap((x) => x.cached)) {
      expect(() => createClassifier(`${p}:m`)).toThrow(/Unknown System One backend/);
    }
    expect(getContainer()).toEqual({});
    settings.systemOneBackend = d.backend;
    settings.systemOneDisabled = d.disabled;
    for (const p of d.cached) {
      registerBackend(p, (model) => new FakeClassifier({ model }));
      resolveClassifier(`${p}:m`);
    }
    getContainer().dirty = true;
  });
});

it("every *system-one*.test.ts in the repo calls useCleanSystemOneState()", () => {
  const packages = fileURLToPath(new URL("../../../", import.meta.url));
  // Only each package's test/ tree: walking node_modules made this time out under load.
  const files = readdirSync(packages)
    .filter((p) => existsSync(join(packages, p, "test")))
    .flatMap((p) =>
      readdirSync(join(packages, p, "test"), { recursive: true, encoding: "utf8" }).map((f) =>
        join(p, "test", f),
      ),
    )
    .filter((f) => /system-one.*\.test\.ts$/.test(f));
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    expect(readFileSync(join(packages, f), "utf8"), f).toContain("useCleanSystemOneState()");
  }
});
