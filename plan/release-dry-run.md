# Release dry run: 2.1.0-alpha.0 (local)

Date: 2026-12-11. Spec 08 §3.4 (parity), §5.6 (versioning) and §5.7 (release workflow); plan P5 row REL.
Nothing was published, no npm login, no token, no git.

Reproduce: `bash scripts/release/dry-run.sh` (`KEEP=1` keeps the scratch copy). It copies the repo to a
`mktemp -d` directory (no `node_modules`, `dist`, `reference/`, `.env*` except `.env.template`; the
installed `node_modules` are symlinked), works only there, and deletes it on exit.

## Results

| Check | Result | Evidence |
| --- | --- | --- |
| changesets config valid | pass | `changeset version` reads `.changeset/config.json` (`@changesets/config` 4.1.0 schema) and `.changeset/pre.json` (`mode: pre`, `tag: alpha`) without error |
| every package moves together | pass | all 20 published packages `2.0.0` -> `2.1.0-alpha.0`; `@shyftlabs/continuum-test-utils` (private, ignored) stays `0.0.0` |
| release-job checks | pass | tag `v2.1.0-alpha.0` equals every published version (the `release.yml` loop); `CONTINUUM_RELEASE=1 vitest version.test` on the fresh build: 11 files, 32 tests pass (`VERSION` built in, not `0.0.0`) |
| `pnpm -r publish --dry-run --no-git-checks --tag alpha` | pass | 20 packages, all `2.1.0-alpha.0` |
| tarball contents | pass | `scripts/release/check-tarballs.ts`: 20/20 tarballs ship `package.json`, `LICENSE`, `NOTICE`, `README.md`, every file `exports`/`main`/`types`/`bin` names (ESM, CJS, `.d.ts`, `.d.cts`), no `workspace:` range left; no `src/`, `test/`, `*.test.*`, `.env*`, `.tsbuildinfo`; no content matching OpenAI/Anthropic/AWS/GitHub/Slack key or private-key patterns |
| aggregate-changelog | pass | output below |
| provenance (`npm publish --provenance`) | deferred | needs GitHub Actions OIDC (`id-token: write`) and the npm trusted-publisher setup per package |
| GitHub Release / tag verify on a real tag | deferred | needs git, the GitHub repo and CI; there is no `.git` here (owner does git) |

Tarballs (files, `.d.ts`/`.d.cts`): agent 86/22, cli 22/4, connectors 56/12, continuum 16/4, core 10/2,
evaluation 32/8, headroom 10/2, llm 22/6, llm-anthropic 20/4, llm-openai 20/4, memory 10/2, memory-mem0
10/2, observability 58/14, runtime 28/8, session 10/2, session-redis 22/6, system-one 44/12, temporal 38/10,
tools 118/26, trace 46/10.

`aggregate-changelog` output for the dry-run changeset (`"@shyftlabs/continuum-core": minor`, summary
`[Added] TypeScript port of Continuum 2.1.0 (release dry run entry).`):

```
aggregate-changelog: wrote ## [2.1.0-alpha.0] — 2026-12-11 (1 entries)
## [2.1.0-alpha.0] — 2026-12-11

### Added
- TypeScript port of Continuum 2.1.0 (release dry run entry).
```

## Found and fixed

- **`changeset version` failed at the end** (`Command "@biomejs/biome" not found`, exit 1): changesets 3
  auto-detects `biome.json` and runs `pnpm exec @biomejs/biome format` on the changelogs, which is the
  package name, not the `biome` binary. Biome's markdown formatter is off in this repo anyway, so
  `.changeset/config.json` now sets `"format": false`.

## Owner decision needed before the first real alpha

`changeset version` bumps from the current `package.json` version (changesets 3 has no
`initialVersions`). Every package is at the `0.0.0` placeholder, so the first minor changeset gives
`0.1.0-alpha.0`, not `2.1.0-alpha.0`. The dry run sets a one-time **`2.0.0` baseline** on every published
package first (in the scratch copy only), then a minor changeset gives `2.1.0-alpha.0`. Before the first
real release the same baseline has to land in the repo once (for example
`pnpm -r --filter './packages/*' exec npm pkg set version=2.0.0`, skipping private packages), or the
`version` fields are set to `2.1.0-alpha.0` directly and the first publish runs without `changeset version`.
`docs/versioning.md` says nobody edits the version by hand; this one-time step is the exception.

## Parity (spec 08 §3.4)

`pnpm parity:check`: exit 0. The 5 `test_log_content_redaction.py::TestTheDocsMatchTheCode` doc-claim
nodes are now ported (`packages/core/test/unit/logging/log-content-redaction-docs.test.ts`, against the TS
`docs/installation.md`, `biome.json` and `.env.template`). The 27 remaining root-unit pending nodes
(`tests/unit/test_local_shop_resources.py::*`, 26, and
`test_user_id_prompt_injection.py::TestLocalShopIsNotVulnerable::...`, 1) import or read the
gateway-local-shop playground app, which has no TS port yet; they stay `pending` with owner `08-WP8a`
(Phase 6), like the 209 playground nodes (owner `08-WP8`). The parity map reaches 100% only after Phase 6,
which also gates leaving pre mode (`changeset pre exit` -> `2.1.0`).
