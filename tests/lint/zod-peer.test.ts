// TS-only: a zod in `dependencies` gives an app on another zod 3 minor a second copy, and its
// schemas then fail to type-check against the SDK's (defineOutputSchema: TS2345 on `_cached`).
// zod is a peer wherever a package uses it, so the app and the SDK share one copy.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGES = fileURLToPath(new URL("../../packages", import.meta.url));

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const manifests: Manifest[] = readdirSync(PACKAGES).map(
  (dir) => JSON.parse(readFileSync(join(PACKAGES, dir, "package.json"), "utf8")) as Manifest,
);

describe("zod is a peer", () => {
  it("no package lists zod in dependencies, and every zod peer accepts any zod 3 from 3.23.8", () => {
    const offenders = manifests.flatMap((m) => [
      ...(m.dependencies?.zod === undefined ? [] : [`${m.name} dependencies`]),
      ...(m.peerDependencies?.zod === undefined || m.peerDependencies.zod === "^3.23.8"
        ? []
        : [`${m.name} peer ${m.peerDependencies.zod}`]),
    ]);
    expect(offenders).toEqual([]);
  });
});
