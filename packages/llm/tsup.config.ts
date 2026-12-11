import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

// shims: the CJS build needs `import.meta.url` for the createRequire that loads the tokenizer ranks.
export default defineConfig(definePackageConfig({ shims: true }));
