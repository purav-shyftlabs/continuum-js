<!--
Thanks for the PR! Please fill in the sections below.
PR title must follow Conventional Commits: feat: | fix: | docs: | chore: | test: | perf: | ci:
PRs target `dev` (not `main`). See CONTRIBUTING.md for the branch model.
-->

## What

<!-- One-line summary of the change. -->

## Why

<!-- The reason for the change: link the issue if there is one (e.g. Closes #123). -->

## How tested

<!-- unit / integration / conformance / manual. Paste output if helpful. Note runtimes tried (Node 22/24, Bun, Deno). -->

## Type of change

- [ ] `feat`: new user-facing feature
- [ ] `fix`: bug fix
- [ ] `docs`: documentation only
- [ ] `chore`: refactor / deps / tooling
- [ ] `test`: test-only change
- [ ] `perf`: performance improvement
- [ ] `ci`: CI / build config

## Checklist

- [ ] PR targets `dev` (not `main`)
- [ ] PR title follows [Conventional Commits](https://www.conventionalcommits.org/)
- [ ] Every commit is signed off (`git commit -s`) per the [DCO](https://developercertificate.org)
- [ ] `pnpm test` passes locally
- [ ] `pnpm lint` passes
- [ ] `pnpm typecheck` passes
- [ ] Tests added or updated for the change (conformance cases if wire output changes)
- [ ] Docs updated if user-facing
- [ ] A changeset added (`pnpm changeset`) if user-facing
- [ ] No secrets, credentials, or `.env` files committed
