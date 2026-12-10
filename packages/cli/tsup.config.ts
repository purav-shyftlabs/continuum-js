import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

// bin.ts is an extra entry (not an export); shims give the CJS build an import.meta.url for the assets.
export default defineConfig(
  definePackageConfig({
    platform: "node",
    shims: true,
    entry: { index: "src/index.ts", bin: "src/bin.ts" },
  }),
);
