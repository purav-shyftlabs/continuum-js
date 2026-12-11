// Ported from playground/gateway-local-shop/config.py (the .env block). Side-effect entry for
// `node --import ./src/env.ts`: the repo-root .env wins over shell exports. This app clears no
// stale vars (Python's clear list is commented out), see TROUBLESHOOTING-gateway-env.md.
import { loadEnv } from "../../_shared/env.ts";

loadEnv(undefined, []);
