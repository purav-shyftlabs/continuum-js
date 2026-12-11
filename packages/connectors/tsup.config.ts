import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

export default defineConfig(definePackageConfig({ platform: "node", shims: true }));
