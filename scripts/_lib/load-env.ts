// Shared helpers for the runnable scripts: repo-root .env loading (python-dotenv) and the entry guard.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

/** The repo root `.env`. */
export const ENV_PATH: string = fileURLToPath(new URL("../../.env", import.meta.url));

/**
 * `load_dotenv(path, override=...)`: sets the file's variables in `process.env` (existing ones are
 * kept unless `override`). Returns the file's values (`dotenv_values`), empty when it is absent.
 */
export function loadEnv(path: string = ENV_PATH, override = false): Record<string, string> {
  if (!existsSync(path)) return {};
  const values = parseEnv(readFileSync(path, "utf8")) as Record<string, string>;
  for (const [key, value] of Object.entries(values)) {
    if (override || process.env[key] === undefined) process.env[key] = value;
  }
  return values;
}

/** Python `if __name__ == "__main__"`: true when `moduleUrl` is the script node was started with. */
export function isMain(moduleUrl: string): boolean {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === moduleUrl;
}

/** Run a script's `main` and exit with its code once stdout is flushed (open client sockets must not
 * keep the process alive); an uncaught error prints and exits 1, like a Python traceback. */
export function runMain(main: () => Promise<number>): void {
  main().then(
    (code) => process.stdout.write("", () => process.exit(code)),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );
}
