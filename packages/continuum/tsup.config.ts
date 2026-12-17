import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

const base = definePackageConfig();

export default defineConfig({
  ...base,
  // The `continuum` executable is a build entry but not an export: importing it runs the CLI.
  entry: { ...(base.entry as Record<string, string>), "cli/bin": "src/cli/bin.ts" },
  // Only the root entry's declarations are bundled; scripts/write-dts.mjs writes the subpath ones.
  dts: { entry: { index: "src/index.ts" } },
});
