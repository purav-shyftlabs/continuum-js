#!/usr/bin/env bash
# Local release dry run (spec 08 §5.6/§5.7) in a scratch copy of the repo; the repo is never changed and
# nothing is published. Steps: copy the repo, apply the one-time 2.0.0 baseline (so the first minor
# changeset in alpha pre mode gives 2.1.0-alpha.0), `changeset version`, check every published package
# moved to the same version, aggregate the root CHANGELOG, build, then `pnpm publish --dry-run` and
# `pnpm pack` every package and check each tarball's contents.
#   bash scripts/release/dry-run.sh            (KEEP=1 keeps the scratch copy)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
EXPECTED="${EXPECTED:-2.1.0-alpha.0}"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/continuum-release-dry-run.XXXXXX")"
[[ "${KEEP:-}" == 1 ]] || trap 'rm -rf "$SCRATCH"' EXIT
echo "scratch copy: $SCRATCH"

rsync -a --include '.env.template' --exclude '.env' --exclude '.env.*' --exclude node_modules \
  --exclude reference --exclude .cache --exclude dist --exclude coverage --exclude spikes \
  --exclude '*.tgz' --exclude '*.tsbuildinfo' "$REPO/" "$SCRATCH/"
# Reuse the installed dependencies instead of a fresh install.
for nm in "$REPO"/node_modules "$REPO"/{packages,tests}/*/node_modules "$REPO"/{conformance,docs}/node_modules; do
  rel="${nm#"$REPO"/}"
  if [[ -d "$nm" && -d "$SCRATCH/$(dirname "$rel")" ]]; then ln -s "$nm" "$SCRATCH/$rel"; fi
done
cd "$SCRATCH"

echo "== baseline: published packages at 0.0.0 -> 2.0.0 (one-time, before the first alpha)"
node -e '
const fs = require("node:fs");
for (const d of fs.readdirSync("packages")) {
  const f = `packages/${d}/package.json`;
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  if (p.private || p.version !== "0.0.0") continue;
  p.version = "2.0.0";
  fs.writeFileSync(f, `${JSON.stringify(p, null, 2)}\n`);
}'
cat > .changeset/dry-run-first-alpha.md <<'EOF'
---
"@shyftlabs/continuum-core": minor
---

[Added] TypeScript port of Continuum 2.1.0 (release dry run entry).
EOF

echo "== changeset version (pre mode: $(node -p 'require("./.changeset/pre.json").tag'))"
pnpm exec changeset version
node -e '
const fs = require("node:fs");
const want = process.argv[1];
let bad = 0;
for (const d of fs.readdirSync("packages")) {
  const p = JSON.parse(fs.readFileSync(`packages/${d}/package.json`, "utf8"));
  const ok = p.private ? p.version === "0.0.0" : p.version === want;
  console.log(`${ok ? "ok " : "BAD"} ${p.name} ${p.version}${p.private ? " (private, ignored)" : ""}`);
  bad += ok ? 0 : 1;
}
if (bad) { console.error(`${bad} package(s) not at ${want}`); process.exit(1); }' "$EXPECTED"

echo "== aggregate-changelog"
node scripts/release/aggregate-changelog.ts --root "$SCRATCH" --date "$(date +%F)"
awk -v v="## [$EXPECTED]" 'index($0, v) == 1 {on = 1} on && /^## \[/ && index($0, v) != 1 {exit} on' CHANGELOG.md

echo "== build"
pnpm build >/dev/null

echo "== release job checks: tag v$EXPECTED matches every published version; VERSION built in"
for p in packages/*/package.json; do
  node -e 'const p = require(process.argv[1]); process.exit(!p.private && p.version !== process.argv[2] ? 1 : 0)' \
    "./$p" "$EXPECTED" || { echo "tag v$EXPECTED does not match $p"; exit 1; }
done
CONTINUUM_RELEASE=1 pnpm exec vitest run --project unit version.test 2>&1 | grep -E 'Test Files|Tests '

echo "== pnpm publish --dry-run"
pnpm -r --filter './packages/*' --config.workspace-concurrency=1 publish --dry-run --no-git-checks --tag alpha \
  >publish.log 2>&1 || { cat publish.log; exit 1; }
grep -E '^npm notice (name|version|total files):' publish.log | paste - - - | awk '{print $4 "@" $8 ", " $NF " files"}'
echo "$(grep -c '^npm notice name:' publish.log) packages would be published (dry run)"

echo "== pack and inspect tarballs"
mkdir -p "$SCRATCH/.tarballs"
pnpm -r --filter './packages/*' pack --pack-destination "$SCRATCH/.tarballs" >/dev/null
node "$REPO/scripts/release/check-tarballs.ts" "$SCRATCH/.tarballs" "$EXPECTED"
