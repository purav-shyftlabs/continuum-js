// cli conformance (spec 08 section 4.3.11) against @shyftlabs/continuum-cli (04-WP7): the managed `.env`
// block, the managed-env writer, the docker compose argv and the MinIO secret bootstrap.
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import { readText } from "../../../packages/cli/src/env.js";
import {
  applyManagedEnv,
  buildComposeCommand,
  composeFilePath,
  ensureMinioSecret,
  main,
  parseArgs,
  renderManagedBlock,
} from "../../../packages/cli/src/index.js"; // from src: the package exports point at dist
import { defineArea } from "./cases.js";

/** Run `fn` with stdout/stderr writes and console output captured. */
async function captured<T>(
  fn: () => T | Promise<T>,
): Promise<{ value: T; out: string; err: string }> {
  let out = "";
  let err = "";
  const write = (to: "out" | "err") => (s: unknown) => {
    if (to === "out") out += String(s);
    else err += String(s);
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(write("out"));
  vi.spyOn(process.stderr, "write").mockImplementation(write("err"));
  vi.spyOn(console, "log").mockImplementation((...a) => write("out")(`${a.join(" ")}\n`));
  vi.spyOn(console, "error").mockImplementation((...a) => write("err")(`${a.join(" ")}\n`));
  try {
    return { value: await fn(), out, err };
  } finally {
    vi.restoreAllMocks();
  }
}

/** Python `_with_env`: run `fn` on a fresh `.env` holding `text` (absent when null). */
function withEnv<T>(text: string | null, fn: (path: string) => T): [T, string | null] {
  const dir = mkdtempSync(join(tmpdir(), "conf-cli-"));
  try {
    const path = join(dir, ".env");
    if (text !== null) writeFileSync(path, text);
    const result = fn(path);
    return [result, existsSync(path) ? readText(path) : null];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

defineArea("cli", {
  "managed-block": (i) => renderManagedBlock(i.profile),
  "managed-env": (i) => {
    const [warnings, env] = withEnv(i.env, (p) => applyManagedEnv(p, i.profile));
    return { env, warnings };
  },
  "compose-argv": (i) => {
    // Python patches compose_file_path(); the bundled path is swapped for the case's here.
    const real = composeFilePath();
    const swap: Record<string, string> = {
      [real]: i.compose_file,
      [dirname(real)]: dirname(i.compose_file),
    };
    return buildComposeCommand(i.action, i.profile, {
      envFile: i.env_file,
      extraArgs: i.extra_args,
    }).map((a) => swap[a] ?? a);
  },
  "minio-secret": (i) => {
    vi.stubEnv("MINIO_ROOT_PASSWORD", i.shell ?? undefined);
    const [messages, text] = withEnv(i.env, ensureMinioSecret);
    return `${messages.join("\n")}\n---\n${text ?? "<absent>"}`;
  },
  // spec 08 §8.2 parity checks: --json-spec, parse exit codes, docker missing.
  "json-spec": async (i) => JSON.parse((await captured(() => main(i.argv))).out),
  "exit-code": async (i) =>
    (
      await captured<number | string>(() => {
        try {
          parseArgs(i.argv);
          return "ok";
        } catch {
          return main(i.argv); // fails the same way, mapped to main()'s exit code
        }
      })
    ).value,
  "docker-missing": async (i) => {
    const bin = mkdtempSync(join(tmpdir(), "conf-cli-bin-"));
    const cwd = mkdtempSync(join(tmpdir(), "conf-cli-cwd-"));
    const before = process.cwd();
    try {
      if (i.daemon) {
        writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 1\n");
        chmodSync(join(bin, "docker"), 0o755);
      }
      vi.stubEnv("PATH", bin);
      process.chdir(cwd);
      const { value, err } = await captured(() => main(i.argv));
      return { code: value, stderr: err, env_written: existsSync(join(cwd, ".env")) };
    } finally {
      process.chdir(before);
      rmSync(bin, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  },
});
