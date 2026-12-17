// Runs after tsup: the subpath entries (tools/umbrella-entries.mjs) are one `export *` line each, so
// their declarations are that same line. Bundling them with the root entry made rollup-plugin-dts
// hoist every package's side-effect imports into each one (so `/agent` pulled in the Temporal types).
import { readFileSync, writeFileSync } from "node:fs";

const { exports: map } = JSON.parse(readFileSync("package.json", "utf8"));
for (const key of Object.keys(map)) {
  if (key === "." || key === "./package.json") continue;
  const name = key.slice(2);
  const line = readFileSync(`src/${name}.ts`, "utf8")
    .split("\n")
    .find((l) => l.startsWith("export * from"));
  if (!line) throw new Error(`src/${name}.ts is not a re-export entry`);
  writeFileSync(`dist/${name}.d.ts`, `${line}\n`);
  writeFileSync(`dist/${name}.d.cts`, `${line}\n`);
}
