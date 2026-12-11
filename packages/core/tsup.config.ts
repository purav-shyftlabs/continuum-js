import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

// shims: the CJS build needs `import.meta.url` for the synchronous loads (requireSync).
export default defineConfig(definePackageConfig({ shims: true }));
