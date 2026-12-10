// Ported from tests/unit/test_cli.py @ continuum 2.1.0 (fa2f7de)
// The pure logic of the `continuum` CLI: profile specs, the docker compose argv builder, bundled
// compose-file resolution and the idempotent managed `.env` writer. Docker is never touched here.
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyManagedEnv,
  buildComposeCommand,
  composeFilePath,
  MANAGED_BEGIN,
  MANAGED_END,
  PROFILES,
} from "../../src/index.js";

const tmpPath = () => mkdtempSync(join(tmpdir(), "cli-"));
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe("test_cli", () => {
  // --- Profile specifications ---

  it("test_three_profiles_are_defined", () => {
    expect(new Set(Object.keys(PROFILES))).toEqual(new Set(["minimal", "standard", "full"]));
  });

  it("test_minimal_profile_is_redis_plus_qdrant_only", () => {
    const spec = PROFILES.minimal;
    expect(spec?.composeProfiles).toEqual(["minimal"]);
    // Minimal must steer the app at qdrant and switch off the heavy optional tiers.
    expect(spec?.env.VECTOR_STORE_PROVIDER).toBe("qdrant");
    expect(spec?.env.LANGFUSE_ENABLED).toBe("false");
    expect(spec?.env.TEMPORAL_ENABLED).toBe("false");
  });

  it("test_standard_profile_adds_langfuse_but_not_temporal", () => {
    const spec = PROFILES.standard;
    expect(spec?.composeProfiles).toEqual(["standard"]);
    expect(spec?.env.LANGFUSE_ENABLED).toBe("true");
    expect(spec?.env.TEMPORAL_ENABLED).toBe("false");
  });

  it("test_full_profile_enables_everything", () => {
    const spec = PROFILES.full;
    expect(spec?.composeProfiles).toEqual(["full"]);
    expect(spec?.env.LANGFUSE_ENABLED).toBe("true");
    expect(spec?.env.TEMPORAL_ENABLED).toBe("true");
  });

  // --- Bundled compose file ---

  it("test_compose_file_path_points_at_a_real_bundled_file", () => {
    const path = composeFilePath();
    expect(statSync(path).isFile()).toBe(true);
    expect(basename(path)).toBe("docker-compose.yml");
  });

  it("test_compose_file_is_packaged_under_continuum_infra", () => {
    // TS layout: packages/cli/assets/ (package.json "files") stands in for continuum/infra/.
    const path = composeFilePath();
    expect(basename(dirname(path))).toBe("assets");
    expect(basename(dirname(dirname(path)))).toBe("cli");
  });

  // --- docker compose argv builder ---

  it("test_build_up_command_pins_project_profile_and_detach", () => {
    const argv = buildComposeCommand("up", "minimal", { envFile: "/tmp/.env" });
    expect(argv.slice(0, 2)).toEqual(["docker", "compose"]);
    expect(argv).toContain("-f");
    // stable project name so containers are identical regardless of install location
    expect(argv).toContain("-p");
    expect(argv).toContain("continuum");
    expect(argv).toContain("--profile");
    expect(argv).toContain("minimal");
    // env-file threads the user's secrets/overrides into compose
    expect(argv).toContain("--env-file");
    expect(argv).toContain("/tmp/.env");
    expect(argv.slice(-2)).toEqual(["up", "-d"]);
  });

  it("test_build_down_command_enables_all_profiles", () => {
    // `down` ignores profiled services unless their profile is active, so tearing the WHOLE stack
    // down activates every profile.
    const argv = buildComposeCommand("down", null, { envFile: null });
    expect(argv).toContain("down");
    for (const name of ["minimal", "standard", "full"]) expect(argv).toContain(name);
    expect(argv.filter((a) => a === "--profile")).toHaveLength(3);
  });

  it("test_build_status_and_logs_enable_all_profiles", () => {
    // Same reason as down: ps/logs only see services in active profiles.
    for (const action of ["ps", "logs"]) {
      const argv = buildComposeCommand(action, null, { envFile: null });
      expect(argv.filter((a) => a === "--profile")).toHaveLength(3);
    }
  });

  it("test_build_command_omits_env_file_when_absent", () => {
    expect(buildComposeCommand("up", "full", { envFile: null })).not.toContain("--env-file");
  });

  // --- Managed .env writer ---

  it("test_apply_managed_env_creates_file_with_delimited_block", () => {
    const envPath = join(tmpPath(), ".env");
    applyManagedEnv(envPath, "minimal");
    const text = readFileSync(envPath, "utf8");
    expect(text).toContain(MANAGED_BEGIN);
    expect(text).toContain(MANAGED_END);
    expect(text).toContain("VECTOR_STORE_PROVIDER=qdrant");
    expect(text).toContain("LANGFUSE_ENABLED=false");
  });

  it("test_apply_managed_env_is_idempotent", () => {
    const envPath = join(tmpPath(), ".env");
    applyManagedEnv(envPath, "minimal");
    const first = readFileSync(envPath, "utf8");
    applyManagedEnv(envPath, "minimal");
    const second = readFileSync(envPath, "utf8");
    expect(first).toBe(second);
    // exactly one managed block, not two stacked copies
    expect(count(second, MANAGED_BEGIN)).toBe(1);
  });

  it("test_apply_managed_env_preserves_user_content_outside_block", () => {
    const envPath = join(tmpPath(), ".env");
    writeFileSync(envPath, "OPENAI_API_KEY=sk-user-secret\n");
    applyManagedEnv(envPath, "minimal");
    const text = readFileSync(envPath, "utf8");
    expect(text).toContain("OPENAI_API_KEY=sk-user-secret");
    expect(text).toContain("VECTOR_STORE_PROVIDER=qdrant");
  });

  it("test_apply_managed_env_switching_profiles_replaces_block", () => {
    const envPath = join(tmpPath(), ".env");
    applyManagedEnv(envPath, "minimal");
    applyManagedEnv(envPath, "standard");
    const text = readFileSync(envPath, "utf8");
    expect(count(text, MANAGED_BEGIN)).toBe(1);
    expect(text).toContain("LANGFUSE_ENABLED=true"); // standard
    expect(text).not.toContain("LANGFUSE_ENABLED=false"); // minimal value gone
  });

  it("test_apply_managed_env_warns_on_user_value_conflict", () => {
    const envPath = join(tmpPath(), ".env");
    // User pinned a managed key OUTSIDE the block to a different value.
    writeFileSync(envPath, "LANGFUSE_ENABLED=true\n");
    const warnings = applyManagedEnv(envPath, "minimal"); // minimal wants false
    expect(warnings.some((w) => w.includes("LANGFUSE_ENABLED"))).toBe(true);
    expect(existsSync(envPath)).toBe(true);
  });
});
