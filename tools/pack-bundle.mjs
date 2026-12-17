// Packs the one published package: shyftlabs-continuum-ts with every internal @shyftlabs/continuum-*
// package inside it as plain files (`packages/<name>/`). Their imports of each other are rewritten to
// the package's private import map (`#continuum/<name>[/<sub>]`, package.json "imports"), plain Node
// resolution that npm, pnpm, yarn and bun all install the same way (bundleDependencies is not: npm
// prunes bundled packages that are not dependencies, and yarn 1 and bun fetch dependencies from the
// registry). Usage (after `pnpm build`): node tools/pack-bundle.mjs <out-dir>
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const PREFIX = "@shyftlabs/continuum-";
const out = resolve(process.argv[2] ?? "dist-pack");
const work = mkdtempSync(join(tmpdir(), "continuum-bundle-"));
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"] });

/** `pnpm pack` (which turns workspace:* into versions) into `dest`; returns the tarball path. */
function pack(dir, dest) {
  mkdirSync(dest, { recursive: true });
  const before = new Set(readdirSync(dest));
  run("pnpm", ["pack", "--pack-destination", dest], dir);
  const made = readdirSync(dest).find((f) => !before.has(f));
  if (!made) throw new Error(`pnpm pack produced nothing in ${dir}`);
  return join(dest, made);
}

const untar = (tgz, dir) => {
  mkdirSync(dir, { recursive: true });
  run("tar", ["-xzf", tgz, "-C", dir, "--strip-components=1"]);
};

/** Every exports target path prefixed with `base` (conditions kept). */
const rebase = (value, base) =>
  typeof value === "string"
    ? `./${base}/${value.replace(/^\.\//, "")}`
    : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rebase(v, base)]));

function* codeFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* codeFiles(p);
    else if (/\.(c|m)?js$|\.d\.(c|m)?ts$/.test(name)) yield p;
  }
}

const internal = readdirSync(join(ROOT, "packages"))
  .map((d) => join(ROOT, "packages", d))
  .filter((dir) => {
    try {
      const { name } = readJson(join(dir, "package.json"));
      return name.startsWith(PREFIX) && name !== "@shyftlabs/continuum-test-utils";
    } catch {
      return false;
    }
  });

try {
  const stage = join(work, "package");
  untar(pack(join(ROOT, "packages/continuum"), join(work, "tgz")), stage);
  const umbrella = readJson(join(stage, "package.json"));
  const deps = Object.fromEntries(
    Object.entries(umbrella.dependencies ?? {}).filter(([n]) => !n.startsWith(PREFIX)),
  );
  const peers = { ...umbrella.peerDependencies };
  const optional = { ...umbrella.peerDependenciesMeta };
  const imports = {};
  const sideEffects = [...(umbrella.sideEffects ?? [])];
  const specs = new Map(); // "@shyftlabs/continuum-x/sub" -> "#continuum/x/sub"
  // Declaration files name each other by relative path instead: TypeScript's "node" (node10)
  // resolution, which Next.js and many apps use, does not read the "imports" map.
  const decls = new Map(); // "@shyftlabs/continuum-x/sub" -> { esm, cjs } JS paths in the stage

  for (const dir of internal) {
    const pkg = readJson(join(dir, "package.json"));
    const short = pkg.name.slice(PREFIX.length);
    const target = join(stage, "packages", short);
    untar(pack(dir, join(work, "tgz")), target);
    for (const [key, value] of Object.entries(pkg.exports ?? {})) {
      if (key === "./package.json") continue;
      const sub = key === "." ? "" : key.slice(1);
      imports[`#continuum/${short}${sub}`] = rebase(value, `packages/${short}`);
      specs.set(`${pkg.name}${sub}`, `#continuum/${short}${sub}`);
      decls.set(`${pkg.name}${sub}`, {
        esm: join(stage, "packages", short, value.import.default),
        cjs: join(stage, "packages", short, value.require.default),
      });
    }
    // Third-party dependencies resolve from the app's node_modules, so the umbrella declares them.
    for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
      if (!name.startsWith(PREFIX) && !(name in deps)) deps[name] = range;
    }
    for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
      if (name.startsWith(PREFIX) || name in peers) continue;
      peers[name] = range;
      if (pkg.peerDependenciesMeta?.[name]?.optional) optional[name] = { optional: true };
    }
    // The umbrella's "sideEffects" now governs these files: carry over the ones that have side
    // effects (a register or runtime entry), or bundlers drop those imports.
    if (pkg.sideEffects !== false) {
      const own = Array.isArray(pkg.sideEffects) ? pkg.sideEffects : ["./**"];
      sideEffects.push(...own.map((f) => `./packages/${short}/${f.replace(/^\.\//, "")}`));
    }
    // Without its own package.json the folder belongs to the umbrella, so `#continuum/*` resolves.
    rmSync(join(target, "package.json"));
  }
  // zod is required at load time; a dependency (not a peer) so yarn installs it too.
  deps.zod ??= peers.zod;
  for (const name of Object.keys(deps)) {
    delete peers[name];
    delete optional[name];
  }

  // A quoted specifier becomes its import-map name; any other mention (messages, comments) names
  // the public subpath a user would import.
  const quoted = /(["'`])(@shyftlabs\/continuum-[a-z0-9-]+(?:\/[a-z0-9-/]+)?)\1/g;
  for (const file of codeFiles(stage)) {
    const src = readFileSync(file, "utf8");
    const decl = /\.d\.(c|m)?ts$/.exec(file);
    const target = (spec) => {
      if (!decl) return specs.get(spec);
      const rel = relative(dirname(file), decls.get(spec)[decl[1] === "c" ? "cjs" : "esm"]);
      return rel.startsWith(".") ? rel : `./${rel}`;
    };
    const next = src
      .replace(quoted, (m, q, spec) => (specs.has(spec) ? `${q}${target(spec)}${q}` : m))
      .replace(/@shyftlabs\/continuum-([a-z0-9-]+)/g, "shyftlabs-continuum-ts/$1");
    if (next !== src) writeFileSync(file, next);
  }

  umbrella.dependencies = Object.fromEntries(
    Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)),
  );
  umbrella.peerDependencies = peers;
  umbrella.peerDependenciesMeta = optional;
  umbrella.imports = imports;
  umbrella.sideEffects = sideEffects;
  umbrella.files = [...new Set([...(umbrella.files ?? []), "packages"])];
  delete umbrella.devDependencies;
  writeFileSync(join(stage, "package.json"), `${JSON.stringify(umbrella, null, 2)}\n`);

  mkdirSync(out, { recursive: true });
  const name = run("npm", ["pack", "--pack-destination", out], stage)
    .toString()
    .trim()
    .split("\n")
    .at(-1);
  console.log(join(out, name));
} finally {
  rmSync(work, { recursive: true, force: true });
}
