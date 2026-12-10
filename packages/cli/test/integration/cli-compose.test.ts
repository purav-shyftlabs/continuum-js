// Ported from tests/integration/test_cli_compose.py @ continuum 2.1.0 (fa2f7de)
// Each profile resolves to exactly the intended services (via `docker compose config`, which
// validates the bundled file without pulling images or binding host ports), and the bundled compose
// and Temporal config are present and self-consistent. Skipped when Docker is unavailable.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composeFilePath } from "../../src/index.js";

const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

// The bundled compose REQUIRES MINIO_ROOT_PASSWORD; these structural tests don't care about its
// value. Tests that assert the requirement itself override this explicitly.
beforeEach(() => {
  vi.stubEnv("MINIO_ROOT_PASSWORD", "test-minio-secret-for-config");
});

// Expected service sets per profile — the contract minimal ⊂ standard ⊂ full.
const MINIMAL = ["qdrant", "redis-sdk"];
const STANDARD = [
  ...MINIMAL,
  "clickhouse",
  "langfuse-web",
  "langfuse-worker",
  "minio",
  "postgres",
  "redis",
];
const EXPECTED: Record<string, string[]> = {
  minimal: MINIMAL,
  standard: STANDARD,
  full: [...STANDARD, "milvus", "milvus-etcd", "postgres-temporal", "temporal", "temporal-ui"],
};

function compose(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync("docker", ["compose", "-f", composeFilePath(), ...args], {
    encoding: "utf8",
    env,
  });
}

function servicesFor(profile: string): Set<string> {
  const result = compose(["--profile", profile, "config", "--services"]);
  expect(result.status, result.stderr).toBe(0);
  return new Set(
    result.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

const isStrictSubset = (a: Set<string>, b: Set<string>) =>
  a.size < b.size && [...a].every((x) => b.has(x));

describe("test_cli_compose", () => {
  it.skipIf(!dockerOk).each(["full", "minimal", "standard"])(
    "test_profile_resolves_to_expected_services[%s]",
    (profile) => {
      expect(servicesFor(profile)).toEqual(new Set(EXPECTED[profile]));
    },
  );

  it.skipIf(!dockerOk)("test_profiles_are_strictly_nested", () => {
    const minimal = servicesFor("minimal");
    const standard = servicesFor("standard");
    const full = servicesFor("full");
    expect(isStrictSubset(minimal, standard) && isStrictSubset(standard, full)).toBe(true);
  });

  it.skipIf(!dockerOk)("test_bundled_compose_is_valid", () => {
    // `config -q` validates the whole file (syntax, interpolation, volume refs).
    const result = compose(["--profile", "full", "config", "-q"]);
    expect(result.status, result.stderr).toBe(0);
  });

  it.skipIf(!dockerOk)("test_published_ports_are_overridable_via_env", () => {
    // Host ports are parameterized so a user can remap them without editing the bundled file.
    const env = { ...process.env, QDRANT_PORT: "6399", SESSION_REDIS_PORT: "6390" };
    const result = compose(["--profile", "minimal", "config"], env);
    expect(result.status, result.stderr).toBe(0);
    const published = new Set(
      result.stdout
        .split("\n")
        .filter((l) => l.includes("published:"))
        .map((l) => l.split('"')[1]),
    );
    expect(published.has("6399")).toBe(true); // qdrant REST remapped
    expect(published.has("6390")).toBe(true); // session redis remapped
    expect(published.has("6333")).toBe(false); // default no longer used
  });

  it.skipIf(!dockerOk)("test_minio_password_required_and_single_sourced", () => {
    // MINIO_ROOT_PASSWORD is required (compose refuses without it), and the one value feeds
    // MinIO's server password AND every Langfuse S3 client key.
    const base = ["--profile", "full", "config"];
    const { MINIO_ROOT_PASSWORD: _, ...envNo } = process.env;
    const refused = compose([...base, "-q"], envNo);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("MINIO_ROOT_PASSWORD");

    const ok = compose(base, { ...process.env, MINIO_ROOT_PASSWORD: "single-source-check-value" });
    expect(ok.status, ok.stderr).toBe(0);
    const secretLines = ok.stdout.split("\n").filter((l) => l.includes("SECRET_ACCESS_KEY:"));
    expect(secretLines.length).toBeGreaterThan(0); // sanity: we found the client keys
    expect(secretLines.every((l) => l.includes("single-source-check-value"))).toBe(true);
  });

  it("test_qdrant_and_temporal_healthchecks_avoid_missing_tools", () => {
    // qdrant's image has no curl/wget (use bash /dev/tcp), and temporal must bind 0.0.0.0 so the
    // localhost healthcheck can reach it.
    const text = readFileSync(composeFilePath(), "utf8");
    const qdrant = text.split("qdrant:")[1]?.split("milvus-etcd:")[0] ?? "";
    expect(qdrant).not.toContain("curl");
    expect(text).toContain("BIND_ON_IP=0.0.0.0");
  });

  it("test_temporal_dynamic_config_is_bundled_alongside_compose", () => {
    // The compose mounts ./temporal/dynamicconfig; it must ship next to the file.
    const cfg = join(
      dirname(composeFilePath()),
      "temporal",
      "dynamicconfig",
      "development-sql.yaml",
    );
    expect(statSync(cfg).isFile()).toBe(true);
  });
});
