// Ported from tests/unit/memory/test_history_fallback.py @ continuum 2.1.0 (fa2f7de)
// Secure fallback for the memory-history DB when HOME is unwritable (S5): a private, per-uid 0700
// directory under the system temp dir, never a fixed world-writable path. POSIX only (no getuid on
// Windows), as in Python.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _secureFallbackHistoryDir, internals } from "../../../src/config.js";
import { MemoryConfigurationError } from "../../../src/index.js";

const uid = process.getuid?.() ?? 0;
let tmp: string;

// Point the system temp dir at a fresh dir so the real one is never touched.
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "continuum-hist-"));
  vi.spyOn(internals, "tmpdir").mockReturnValue(tmp);
});

describe.skipIf(process.platform === "win32")("TestSecureFallbackHistoryDir", () => {
  it("test_creates_private_0700_dir_owned_by_us", () => {
    const d = _secureFallbackHistoryDir();
    expect(d).toBe(join(tmp, `continuum-${uid}`));
    const info = lstatSync(d);
    expect(info.isDirectory()).toBe(true);
    expect(info.isSymbolicLink()).toBe(false);
    expect(info.uid).toBe(uid);
    expect(info.mode & 0o777).toBe(0o700); // no group/other access
  });

  it("test_stable_across_calls_for_persistence", () => {
    expect(_secureFallbackHistoryDir()).toBe(_secureFallbackHistoryDir());
  });

  it("test_rejects_symlink_at_target", () => {
    const elsewhere = join(tmp, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(tmp, `continuum-${uid}`)); // attacker-planted redirect
    expect(() => _secureFallbackHistoryDir()).toThrow(MemoryConfigurationError);
    expect(() => _secureFallbackHistoryDir()).toThrow(/insecure/);
  });

  it("test_rejects_group_or_other_accessible_dir", () => {
    for (const mode of [0o755, 0o750, 0o705, 0o777, 0o710]) {
      const target = join(tmp, `continuum-${uid}`);
      mkdirSync(target, { recursive: true });
      chmodSync(target, mode); // mkdir mode is umask-masked; force it
      expect(() => _secureFallbackHistoryDir()).toThrow(/insecure/);
    }
  });

  it("test_rejects_dir_not_owned_by_us", () => {
    _secureFallbackHistoryDir();
    // Pretend to be another uid: its dir gets created owned by the real one, so ownership fails.
    vi.spyOn(internals, "getuid").mockReturnValue(uid + 1);
    expect(() => _secureFallbackHistoryDir()).toThrow(MemoryConfigurationError);
  });
});
