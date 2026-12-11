// Side-effect entry: `node --import ../_shared/load-env.ts src/web.ts` loads the repo-root .env
// before any @continuum/* module reads settings.
import { loadEnv } from "./env.ts";

loadEnv();
