// Port of the profile table, bundled compose file and argv builder of continuum/cli.py.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Stable project name so containers/volumes are identical regardless of where the package is
 * installed (otherwise compose derives it from the install directory).
 */
export const PROJECT_NAME = "continuum";

/**
 * Commands that operate on an already-running stack. docker compose excludes profiled services
 * from these unless their profile is active, so every profile is activated to avoid orphaning
 * minimal/standard containers.
 */
export const LIFECYCLE_ALL_PROFILES: ReadonlySet<string> = new Set(["down", "ps", "logs"]);

/** A deployment tier: which compose profiles to activate and the env it implies. */
export interface ProfileSpec {
  readonly composeProfiles: readonly string[];
  /**
   * Env keys written to the managed `.env` block so the SDK only talks to services this profile
   * actually starts.
   */
  readonly env: Readonly<Record<string, string>>;
}

const spec = (profile: string, vectorStore: string, langfuse: string, temporal: string) =>
  Object.freeze({
    composeProfiles: Object.freeze([profile]),
    env: Object.freeze({
      VECTOR_STORE_PROVIDER: vectorStore,
      LANGFUSE_ENABLED: langfuse,
      TEMPORAL_ENABLED: temporal,
    }),
  });

/** Profiles, nested `minimal` ⊂ `standard` ⊂ `full`. */
export const PROFILES: Readonly<Record<string, ProfileSpec>> = Object.freeze({
  minimal: spec("minimal", "qdrant", "false", "false"),
  standard: spec("standard", "qdrant", "true", "false"),
  full: spec("full", "milvus", "true", "true"),
});

/** Filesystem path to the bundled `docker-compose.yml` (inside the installed package). */
export function composeFilePath(): string {
  return fileURLToPath(new URL("../assets/docker-compose.yml", import.meta.url));
}

/**
 * Construct the `docker compose` argv for `action` under `profile`.
 *
 * Global flags (`-f`/`-p`/`--env-file`/`--profile`) must precede the subcommand, so they are
 * assembled first.
 */
export function buildComposeCommand(
  action: string,
  profile: string | null = null,
  options: { envFile?: string | null; extraArgs?: readonly string[] | null } = {},
): string[] {
  const composePath = composeFilePath();
  const argv = [
    "docker",
    "compose",
    "-f",
    composePath,
    "--project-directory",
    dirname(composePath),
    "-p",
    PROJECT_NAME,
  ];
  if (options.envFile != null) argv.push("--env-file", options.envFile);
  if (profile !== null) {
    const known = PROFILES[profile];
    if (!Object.hasOwn(PROFILES, profile) || !known) throw new Error(`Unknown profile: ${profile}`);
    for (const name of known.composeProfiles) argv.push("--profile", name);
  } else if (LIFECYCLE_ALL_PROFILES.has(action)) {
    for (const name of Object.keys(PROFILES)) argv.push("--profile", name);
  }
  argv.push(action);
  if (action === "up") argv.push("-d");
  if (options.extraArgs) argv.push(...options.extraArgs);
  return argv;
}
