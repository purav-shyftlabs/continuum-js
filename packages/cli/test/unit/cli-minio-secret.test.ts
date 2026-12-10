// Ported from tests/unit/test_cli_minio_secret.py @ continuum 2.1.0 (fa2f7de)
// ensureMinioSecret() must generate a strong MINIO_ROOT_PASSWORD when none is set, never overwrite
// a user's strong value, persist it outside the managed block, and warn (not silently fail) when a
// weak value is exported in the shell.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  _isWeakMinioSecret,
  ensureMinioSecret,
  MANAGED_BEGIN,
  MANAGED_END,
} from "../../src/index.js";

const tmpPath = () => mkdtempSync(join(tmpdir(), "cli-minio-"));

function readPw(envPath: string): string | null {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    if (line.trim().startsWith("MINIO_ROOT_PASSWORD="))
      return line.split("=").slice(1).join("=").trim();
  }
  return null;
}

beforeEach(() => {
  vi.stubEnv("MINIO_ROOT_PASSWORD", undefined);
});

describe("TestIsWeakMinioSecret", () => {
  // [pytest id, value]
  it.each([
    ["None", null],
    ["", ""],
    ["  ", "  "],
    ["miniosecret", "miniosecret"],
    ["MinioSecret", "MinioSecret"],
    ["CHANGEME_x", "CHANGEME_x"],
  ])("test_weak[%s]", (_id, v) => {
    expect(_isWeakMinioSecret(v)).toBe(true);
  });

  it.each(["f3a1c0de".repeat(8), "a-strong-one"])("test_strong[%s]", (v) => {
    expect(_isWeakMinioSecret(v)).toBe(false);
  });
});

describe("TestEnsureMinioSecret", () => {
  it("test_generates_when_absent", () => {
    const env = join(tmpPath(), ".env");
    const msgs = ensureMinioSecret(env);
    const pw = readPw(env);
    expect(pw).toHaveLength(64);
    expect(_isWeakMinioSecret(pw)).toBe(false);
    expect(msgs.some((m) => m.includes("Generated"))).toBe(true);
  });

  it("test_replaces_weak_value", () => {
    const env = join(tmpPath(), ".env");
    writeFileSync(env, "MINIO_ROOT_PASSWORD=miniosecret\nOTHER=keep\n");
    ensureMinioSecret(env);
    expect(_isWeakMinioSecret(readPw(env))).toBe(false);
    expect(readFileSync(env, "utf8")).toContain("OTHER=keep"); // unrelated content preserved
  });

  it("test_respects_user_strong_value", () => {
    const env = join(tmpPath(), ".env");
    writeFileSync(env, "MINIO_ROOT_PASSWORD=my-own-strong-secret-123456\n");
    expect(ensureMinioSecret(env)).toEqual([]);
    expect(readPw(env)).toBe("my-own-strong-secret-123456");
  });

  it("test_idempotent", () => {
    const env = join(tmpPath(), ".env");
    ensureMinioSecret(env);
    const first = readPw(env);
    expect(ensureMinioSecret(env)).toEqual([]); // second run: already strong
    expect(readPw(env)).toBe(first);
  });

  it("test_written_outside_managed_block", () => {
    const env = join(tmpPath(), ".env");
    writeFileSync(env, `${MANAGED_BEGIN}\nFOO=bar\n${MANAGED_END}\n`);
    ensureMinioSecret(env);
    const text = readFileSync(env, "utf8");
    // The generated line must sit outside the managed markers.
    const block = text.slice(text.indexOf(MANAGED_BEGIN), text.indexOf(MANAGED_END));
    expect(block).not.toContain("MINIO_ROOT_PASSWORD=");
    expect(_isWeakMinioSecret(readPw(env))).toBe(false);
  });

  it("test_shell_strong_value_left_untouched", () => {
    vi.stubEnv("MINIO_ROOT_PASSWORD", "shell-strong-secret-abcdef123456");
    const env = join(tmpPath(), ".env");
    expect(ensureMinioSecret(env)).toEqual([]);
    expect(existsSync(env)).toBe(false); // nothing written
  });

  it("test_shell_weak_value_warns", () => {
    vi.stubEnv("MINIO_ROOT_PASSWORD", "miniosecret");
    const env = join(tmpPath(), ".env");
    const msgs = ensureMinioSecret(env);
    expect(msgs.some((m) => m.startsWith("warning:"))).toBe(true);
    expect(existsSync(env)).toBe(false); // can't fix via .env when shell shadows it
  });
});
