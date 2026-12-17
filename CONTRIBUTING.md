# Contributing to Continuum

Thanks for your interest in contributing! This document covers the workflow, conventions, and IP terms for landing changes in Continuum.

## Code of Conduct

This project adheres to the [Contributor Covenant v2.1](CODE_OF_CONDUCT.md). By participating, you agree to uphold it. Report unacceptable behavior to **continuum@shyftlabs.io**.

## Licensing

Continuum is licensed under the [Apache License 2.0](LICENSE). By submitting a contribution, you agree that your contribution is licensed under the same Apache 2.0 terms (Section 5 of the license).

### Developer Certificate of Origin (DCO)

All commits must be signed off under the [Developer Certificate of Origin](https://developercertificate.org). This is a lightweight alternative to a CLA — by signing off, you certify that you wrote the code or otherwise have the right to submit it under Apache 2.0.

Add `Signed-off-by: Your Name <your@email>` to every commit. Git can do this automatically:

```bash
git commit -s -m "feat: add structured output schema"
```

PRs without signed-off commits will be blocked by the DCO check.

## Branch model

```
main          ← stable, tagged releases (what users `pnpm add`)
└── dev       ← integration branch — all PRs land here first
    ├── feat/<short-slug>       ← new features
    ├── fix/<short-slug>        ← bug fixes
    └── chore/<short-slug>      ← refactors, deps, docs
```

- **Always branch from `dev`**, never from `main`.
- **PRs target `dev`**, never `main`. `dev` → `main` happens via a release PR cut by a maintainer.
- **Squash-merge into `dev`** (one PR = one commit).
- **Long-lived branches are deleted after merge.**

### Branch protection (maintainers)

Both `main` and `dev` are protected. Configure under **Settings → Branches → Branch protection rules** (or `gh api`):

| Setting | `main` | `dev` |
|---|---|---|
| Require a pull request before merging | ✅ | ✅ |
| Required approving reviews | 1 (from a maintainer) | 1 |
| Dismiss stale approvals on new commits | ✅ | ✅ |
| Require status checks to pass | ✅ | ✅ |
| Required checks | `Lint`, `Typecheck`, `Tests (Node 22)`, `Tests (Node 24)`, `Build & package`, `Conformance` | same |
| Require branches up to date before merging | ✅ | ✅ |
| Require signed-off commits (DCO) | ✅ | ✅ |
| Require linear history | ✅ | ✅ |
| Restrict who can push | maintainers only | maintainers only |
| Allow force pushes / deletions | ❌ | ❌ |

Security is handled out of band, not as a gating check: Dependabot vulnerability **alerts** surface in the **Security** tab (no automated PRs). Direct pushes to `main`/`dev` are disabled; all changes land through PRs.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org):

| Prefix | When to use |
|---|---|
| `feat:` | New user-facing feature |
| `fix:` | Bug fix |
| `docs:` | Documentation only |
| `chore:` | Refactor, deps, tooling |
| `test:` | Test-only changes |
| `perf:` | Performance improvement |
| `ci:` | CI / build config |

A consistent [Conventional Commits](https://www.conventionalcommits.org/) history keeps the changelog and version history clear and makes future release automation straightforward.

## Pull request checklist

Before opening a PR:

1. **Tests pass locally** — `pnpm test` (unit + conformance)
2. **Lint passes** — `pnpm lint`
3. **Type-check passes** — `pnpm typecheck`
4. **Docs updated** if user-facing
5. **A changeset added** (`pnpm changeset`) if user-facing; start the summary with a section tag such as `[Added]` or `[Fixed]` (see [`.changeset/README.md`](.changeset/README.md))
6. **Every commit is signed off** (`git commit -s`)
7. **PR title follows Conventional Commits**

Fill in the PR template — *what / why / how tested*.

## Review process

- First maintainer response: within **3 working days**.
- Approval decision: within **7 working days**.
- 1 approving review from a maintainer + green CI required to merge.

Maintainers may request changes, suggest alternatives, or decline a PR. Decisions come with a reason — see [`MAINTAINERS.md`](MAINTAINERS.md) for tone and escalation.

## Releasing (maintainers)

Releases are cut from `main` and published to npm by GitHub Actions with **npm trusted publishing**
(OIDC, `npm publish --provenance`; no stored token).

1. Land changes on `dev` with changesets, then open a `dev` → `main` release PR.
2. Run `pnpm version-packages` (`changeset version` plus the root `CHANGELOG.md` aggregation). Every
   `shyftlabs-continuum-ts` / `@shyftlabs/continuum-*` package carries **one version** (the changesets `fixed` group); the version lives only in
   each `package.json`, and `VERSION` is injected at build time, never hardcoded. SemVer: feature → MINOR,
   bug fix → PATCH, breaking change → MAJOR.
3. Tag the merged commit `vX.Y.Z` (matching the package version) and publish a GitHub Release from it.
4. The release workflow verifies that the tag matches the version, builds, runs `publint` and
   `attw`, and publishes.

The repo is in changesets **pre mode** (`alpha`) until parity with Python Continuum 2.1.0 is reached.
npm versions are **immutable**: never reuse a number; ship the next patch instead.

## Local setup

Requirements: Node.js 22.12+ (see `.nvmrc`), pnpm 10 (via `corepack enable`), and Python 3.13 with
[pre-commit](https://pre-commit.com) for the hooks. Docker is optional (see below).

```bash
git clone https://github.com/purav-shyftlabs/continuum-js.git
cd continuum-js

corepack enable
pnpm install

pre-commit install                          # Biome (lint + format) and file hygiene on commit
pre-commit install --hook-type pre-push     # tsc -b on push

cp .env.template .env       # add your provider keys
pnpm build                  # infra:up runs the built CLI
pnpm infra:up               # continuum up: Redis + Qdrant (pnpm infra:up full for everything)

pnpm test                   # unit + conformance
```

`pnpm infra:down` and `pnpm infra:status` stop and inspect the stack; `pnpm health` checks every
dependency through the SDK's health checker.

### Code quality

Biome (lint + format) and `tsc` run through pre-commit once installed: Biome on every commit, `tsc` on
push. The same checks run in CI on every PR. Run them manually anytime:

```bash
pnpm lint               # biome ci . (lint + format check)
pnpm format             # biome check --write . (apply fixes and formatting)
pnpm typecheck          # tsc -b
pnpm build              # tsup: ESM + CJS + .d.ts for every package
pnpm lint:all           # pre-commit run --all-files
```

Other test projects: `pnpm test:integration`, `pnpm test:e2e`, `pnpm coverage`, `pnpm conformance`.

### Docker dev environment

`docker/dev/Dockerfile` builds an image with Node 22 and Node 24, pnpm, Bun, Deno, Python 3.13 with uv,
and pre-commit, so you can run the checks on every supported runtime without installing them. The image
holds only toolchains: the repo is mounted at `/repo`, `reference/` read-only, and `node_modules` lives in
a named volume so host and container installs do not clash. Node 22 and 24 can share that volume: the entrypoint
rebuilds `better-sqlite3` when it was built for the other Node, so do not run both at once on one volume.

```bash
docker build -t continuum-dev:local docker/dev

# Interactive shell (NODE_VERSION=22 or 24 picks the default node; node22 / node24 call one directly)
docker run --rm -it \
  -v "$PWD":/repo -v "$PWD/reference":/repo/reference:ro \
  -v continuum-node-modules:/repo/node_modules -v continuum-pnpm-store:/pnpm-store \
  -e NODE_VERSION=24 continuum-dev:local bash

# Inside the container
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test
bun --bun node_modules/vitest/vitest.mjs run --project unit   # unit tests under Bun
deno run -A node_modules/vitest/vitest.mjs run --project unit  # unit tests under Deno
```

## Reporting bugs

Use [`.github/ISSUE_TEMPLATE/bug.yml`](.github/ISSUE_TEMPLATE/bug.yml) — include version, runtime (Node / Bun / Deno / edge) and its version, reproduction steps, expected vs actual behavior. Issues missing a reproduction are auto-closed after 14 days.

## Requesting features

Use [`.github/ISSUE_TEMPLATE/feature.yml`](.github/ISSUE_TEMPLATE/feature.yml) — describe the problem first, then the proposed solution. For larger proposals, open a [GitHub Discussion](https://github.com/purav-shyftlabs/continuum-js/discussions) before writing code.

## Issue labels

Issues are organized along three axes. The issue templates auto-apply a **type** label plus `needs-triage`; maintainers add **area** and **status** labels during triage.

| Axis | Labels | Meaning |
|---|---|---|
| **Type** | `bug`, `feature`, `question`, `documentation`, `research` | What kind of issue it is. `research` = investigation / design exploration, not a concrete bug or feature yet. |
| **Area** | `area:agents`, `area:workflows`, `area:memory`, `area:session`, `area:tools-mcp`, `area:llm`, `area:temporal`, `area:observability`, `area:streaming`, `area:evaluation`, `area:cli`, `area:runtime-compat` | Which part of Continuum is affected — mirrors the "Affected surface" field in the feature template. `area:runtime-compat` marks behaviour that differs between Node, Bun, Deno and edge runtimes. An issue may carry more than one. |
| **Status** | `needs-triage`, `needs-repro`, `blocked`, `good first issue`, `help wanted`, `duplicate`, `invalid`, `wontfix` | Where the issue stands. Newly filed issues start at `needs-triage`. |

Triage convention (maintainers): replace `needs-triage` with the right `area:*` label(s) and, if applicable, a status label. A bug without a reproduction gets `needs-repro` and is auto-closed after 14 days if none is provided. **There is no public `security` label** — security reports go through the private advisory channel below, never a public issue.

## Security issues

**Do not file security issues in public.** See [`SECURITY.md`](SECURITY.md) for the private disclosure channel.

## Questions

Use [GitHub Discussions](https://github.com/purav-shyftlabs/continuum-js/discussions) for usage questions. For commercial / enterprise inquiries: **continuum@shyftlabs.io**.
