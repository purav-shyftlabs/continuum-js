// Ported from playground/headroom-compression-incident-desk/config.py (the .env block). Side-effect
// entry for `node --import ./src/env.ts`: the repo-root .env wins over shell exports, and a gateway
// var (or HEADROOM_ENABLED) commented out in .env must not survive from an old shell export.
import { loadEnv, STALE_VARS } from "../../_shared/env.ts";

loadEnv(undefined, [...STALE_VARS, "HEADROOM_ENABLED"]);

// Python keeps the force commented out (`# os.environ["HEADROOM_ENABLED"] = "true"`), so Headroom
// is on only when .env sets HEADROOM_ENABLED=true (and HEADROOM_MODE=endpoint for the sidecar).
// process.env.HEADROOM_ENABLED = "true";
