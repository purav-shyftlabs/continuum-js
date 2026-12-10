// TS-only: the packed asset (spec 04 WP7). Shells out to `npm pack --dry-run`, so it runs with the
// integration project rather than under the unit timeout.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("packaging", () => {
  it("npm pack ships the bundled compose file and temporal config", () => {
    const pkgDir = fileURLToPath(new URL("../../", import.meta.url));
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: pkgDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files = (JSON.parse(out) as { files: { path: string }[] }[])[0]?.files.map((f) => f.path);
    expect(files).toContain("assets/docker-compose.yml");
    expect(files).toContain("assets/temporal/dynamicconfig/development-sql.yaml");
  });
});
