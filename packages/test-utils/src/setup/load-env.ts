// vitest setupFiles entry: loads the repo .env before tests import anything (Python root conftest).
// Bun auto-loads .env; Deno gets --env-file from the CI script; a missing file is not an error.
export function loadEnv(path: string | URL): void {
  try {
    process.loadEnvFile(path);
  } catch {}
}

loadEnv(new URL("../../../../.env", import.meta.url));
