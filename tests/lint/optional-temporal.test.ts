// TS-only: Temporal is an optional integration (AGENTS.md). npm installs every non-optional peer, so a
// required @temporalio/* peer anywhere in the graph (it was @shyftlabs/continuum-temporal's, reached through
// @shyftlabs/continuum-connectors <- runtime/memory) put ~180 MB of Temporal SDK into every install.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGES = fileURLToPath(new URL("../../packages", import.meta.url));

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const manifests: Manifest[] = readdirSync(PACKAGES).map(
  (dir) => JSON.parse(readFileSync(join(PACKAGES, dir, "package.json"), "utf8")) as Manifest,
);

describe("@temporalio stays optional", () => {
  it("no published package depends on @temporalio/* or requires it as a peer", () => {
    const offenders: string[] = [];
    for (const m of manifests) {
      for (const dep of Object.keys(m.dependencies ?? {})) {
        if (dep.startsWith("@temporalio/")) offenders.push(`${m.name} dependencies ${dep}`);
      }
      for (const peer of Object.keys(m.peerDependencies ?? {})) {
        const optional = m.peerDependenciesMeta?.[peer]?.optional === true;
        if (peer.startsWith("@temporalio/") && !optional) offenders.push(`${m.name} peer ${peer}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
