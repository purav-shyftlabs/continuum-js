// `docker exec taxpilot_postgres psql ...` for the dataset scripts (no shell; argv only).
import { spawnSync } from "node:child_process";
import { pyStrip } from "@shyftlabs/continuum-core";

/**
 * Run SQL through psql in the taxpilot_postgres container with extra output flags and return
 * stdout. Throws the spawn error, or an Error with the stripped stderr on a non-zero exit.
 */
export function dockerPsql(flags: string[], sql: string, timeoutSeconds: number): string {
  const args = ["exec", "taxpilot_postgres", "psql", "-U", "taxpilot", "-d", "taxpilot"];
  const r = spawnSync("docker", [...args, ...flags, "-c", sql], {
    encoding: "utf8",
    timeout: timeoutSeconds * 1000,
    maxBuffer: 1024 ** 3,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(pyStrip(r.stderr));
  return r.stdout;
}
