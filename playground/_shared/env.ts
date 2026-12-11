// Ported from playground/*/config.py (the `load_dotenv(override=True)` + stale-var clearing block).
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

/** The repo-root `.env`, two levels above `playground/_shared/`. */
export const ROOT_ENV_PATH: string = resolve(dirname(fileURLToPath(import.meta.url)), "../../.env");

/**
 * Vars removed from `process.env` when the `.env` file does not set them, so a stale shell export
 * (e.g. an old `export SMART_GATEWAY_URL=...`) can never silently enable the gateway.
 */
export const STALE_VARS: readonly string[] = [
  "SMART_GATEWAY_URL",
  "SMART_GATEWAY_API_KEY",
  "SMART_GATEWAY_DEFAULT_MODE",
  "EMBEDDER_API_BASE",
  "EMBEDDER_API_KEY",
];

/**
 * Load `.env` with override semantics (`.env` wins over shell exports, unlike
 * `process.loadEnvFile`), then delete each of `clear` that the file does not set.
 * A missing file is fine: nothing is set and every var in `clear` is removed.
 */
export function loadEnv(
  envPath: string = ROOT_ENV_PATH,
  clear: readonly string[] = STALE_VARS,
): void {
  const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  Object.assign(process.env, fileEnv);
  for (const name of clear) if (!(name in fileEnv)) delete process.env[name];
}
