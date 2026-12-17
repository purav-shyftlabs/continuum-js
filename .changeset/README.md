# Changesets

Add a changeset for every user-facing change: `pnpm changeset`.

`shyftlabs-continuum-ts` and all `@shyftlabs/continuum-*` packages are released together with one version (the `fixed` group in
`config.json`). Start the summary with a section tag so the release script can group it in the
root `CHANGELOG.md`: `[Security]`, `[Added]`, `[Changed]`, `[Fixed]`, `[Deprecated]`, `[Removed]`
or `[Known limits]`. Prefix breaking changes with `BREAKING:`.

The repo is in pre mode (`alpha`) until parity with Python continuum 2.1.0 is reached.
