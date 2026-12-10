import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

// shims: the CJS build needs `import.meta.url` to find the bundled workflows entry (worker.ts).
export default defineConfig(definePackageConfig({ shims: true }));
