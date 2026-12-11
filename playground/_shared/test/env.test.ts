import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEnv, STALE_VARS } from "../env.ts";

const dirs: string[] = [];
const tempEnv = (content: string | null): string => {
  const dir = mkdtempSync(join(tmpdir(), "p6-env-"));
  dirs.push(dir);
  const path = join(dir, ".env");
  if (content !== null) writeFileSync(path, content);
  return path;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const name = fc.stringMatching(/^P6_[A-Z0-9_]{1,12}$/);
const value = fc.stringMatching(/^[A-Za-z0-9_./:-]{0,20}$/);

describe("loadEnv", () => {
  it("file values override existing exports", () => {
    fc.assert(
      fc.property(fc.dictionary(name, value, { minKeys: 1 }), value, (vars, stale) => {
        for (const key of Object.keys(vars)) vi.stubEnv(key, `${stale}-shell`);
        const body = Object.entries(vars).map(([k, v]) => `${k}=${v}`);
        loadEnv(tempEnv(body.join("\n")), []);
        for (const [k, v] of Object.entries(vars)) expect(process.env[k]).toBe(v);
        vi.unstubAllEnvs();
      }),
    );
  });

  it("clears stale gateway vars absent from the file and keeps those it sets", () => {
    fc.assert(
      fc.property(fc.subarray([...STALE_VARS]), value, (inFile, v) => {
        for (const key of STALE_VARS) vi.stubEnv(key, "stale-shell-export");
        loadEnv(tempEnv(inFile.map((k) => `${k}=${v}`).join("\n")));
        for (const key of STALE_VARS) {
          expect(process.env[key]).toBe(inFile.includes(key) ? v : undefined);
        }
        vi.unstubAllEnvs();
      }),
    );
  });

  it("a missing .env is fine and still clears the stale vars", () => {
    vi.stubEnv("SMART_GATEWAY_URL", "http://stale");
    vi.stubEnv("P6_KEEP", "kept");
    expect(() => loadEnv(tempEnv(null))).not.toThrow();
    expect(process.env.SMART_GATEWAY_URL).toBeUndefined();
    expect(process.env.P6_KEEP).toBe("kept");
  });
});
