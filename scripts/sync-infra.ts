// Keeps packages/cli/assets/ a byte copy of the Python SDK's src/continuum/infra/ (spec 08 §5.9),
// except for the one TLS-certs volume line, whose relative path would escape this repo.
//   node scripts/sync-infra.ts [--check] [--python DIR]   (DIR: Python checkout, default reference/continuum-python)
// --check exits 1 when an asset differs; without it the assets are rewritten from Python.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const FILES = ["docker-compose.yml", "temporal/dynamicconfig/development-sql.yaml"];
const PY_CERTS = "../../../tests/integration/redis_tls/certs:/certs:ro";
const TS_CERTS = "../../session/test/integration/redis_tls/certs:/certs:ro";

/** Python file text -> the TS asset text (the certs volume path is the only change). */
const toTs = (py: string): string => py.split(PY_CERTS).join(TS_CERTS);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function main(): number {
  const { values } = parseArgs({
    options: { check: { type: "boolean" }, python: { type: "string" } },
  });
  const pyInfra = join(
    resolve(root, values.python ?? "reference/continuum-python"),
    "src/continuum/infra",
  );
  const tsAssets = join(root, "packages/cli/assets");
  if (!existsSync(join(pyInfra, "docker-compose.yml"))) {
    console.error(`sync-infra: no Python infra at ${pyInfra}`);
    return 1;
  }
  if (values.check && !existsSync(tsAssets)) {
    console.log(
      "sync-infra: no assets yet (packages/cli/assets arrives with 04-WP7); nothing to check",
    );
    return 0;
  }
  let drift = 0;
  for (const f of FILES) {
    const want = toTs(readFileSync(join(pyInfra, f), "utf8"));
    const dest = join(tsAssets, f);
    const have = existsSync(dest) ? readFileSync(dest, "utf8") : null;
    if (have === want) continue;
    if (values.check) {
      drift++;
      console.error(
        `sync-infra: ${have === null ? "missing" : "differs"} packages/cli/assets/${f}`,
      );
    } else {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, want);
      console.log(`sync-infra: wrote packages/cli/assets/${f}`);
    }
  }
  if (drift) console.error("Run `node scripts/sync-infra.ts` to copy the Python files again.");
  else if (values.check) console.log("sync-infra: assets match Python");
  return drift ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
