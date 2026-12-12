import { defineConfig } from "tsup";
import { definePackageConfig } from "../../tools/tsup.preset.ts";

const base = definePackageConfig();
// deepeval is loaded at run time when installed but not declared as a peer: its @openai/agents peer
// needs zod 4, which npm reports as a conflict with the SDK's zod 3 peer on every install.
export default defineConfig({ ...base, external: [...(base.external ?? []), "deepeval"] });
