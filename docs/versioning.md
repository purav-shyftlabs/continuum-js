# Versioning

How Continuum for TypeScript's version number is defined, exposed at runtime, and released.

## TL;DR

- **One version for every package:** all published `@shyftlabs/continuum-*` packages carry the same version (a
  changesets `fixed` group), mirroring Python's single version.
- **One source of truth per package:** the `version` field of its `package.json`, written by
  `changeset version`. Nobody edits it by hand.
- **Runtime access:** `VERSION` (and `__version__` from `shyftlabs-continuum-ts`) is injected from
  `package.json` at build time; it is **not** a second hardcoded copy.
- **Scheme:** [Semantic Versioning](https://semver.org/spec/v2.0.0.html), `MAJOR.MINOR.PATCH`, with
  pre-releases `2.1.0-alpha.N` while the port is incomplete.
- **Wire compatibility:** each TypeScript version states which Python Continuum version it is
  wire-compatible with (the table at the end of this page and in the root README). The fixtures that
  prove it are versioned separately in `conformance/VERSION` (fixture-set semver; a breaking wire-format
  change bumps its MAJOR and the TS packages' MAJOR).

## Single source of truth

Each package's version lives in its `package.json`:

```json
{
  "name": "shyftlabs-continuum-ts/agent",
  "version": "2.1.0-alpha.0"
}
```

`.changeset/config.json` puts every package in one fixed group (`"fixed": [["shyftlabs-continuum-ts", "@shyftlabs/continuum-*"]]`), so
`changeset version` bumps them all to the same number. Private packages (`shyftlabs-continuum-ts/test-utils`, the
conformance suite, the playground apps) are ignored. `npm view shyftlabs-continuum-ts/agent version` and the npm
package page always reflect that field.

## How `VERSION` works

Rather than duplicating the number in code, every package's `src/version.ts` declares a build-time
constant:

```ts
declare const __CONTINUUM_VERSION__: string;

/** The package version, injected from package.json at build time. */
export const VERSION: string = __CONTINUUM_VERSION__;
```

The shared tsup preset (`tools/tsup.preset.ts`) replaces `__CONTINUUM_VERSION__` with the
`package.json` version when the package is built (`define`). The ESM and CommonJS builds therefore
carry the version they were built from, and they cannot drift from what npm reports.

```ts
import { __version__, VERSION } from "shyftlabs-continuum-ts";

console.log(VERSION === __version__); // true: the umbrella's version, as Python's continuum.__version__
```

- Unlike Python's `importlib.metadata` lookup, there is nothing to read at runtime: no `package.json`
  access, so `VERSION` works on edge runtimes and in bundles.
- In the repository, unbuilt sources run through Vitest, which defines the same constant.

### Why not just hardcode `VERSION = "x.y.z"`?

That is exactly what caused the Python bug fixed in `0.2.2`: `0.2.1` shipped with a hardcoded
`__version__ = "0.2.0"` because the literal was forgotten during the bump. `pip` reported `0.2.1` while
`continuum.__version__` reported `0.2.0`. Two guards keep that from happening here:

- `tests/lint/version-literals.test.ts` fails on any string literal that looks like a version
  (`\d+.\d+.\d+`) in a package's `src/`, outside `version.ts`.
- Each package's `version.test.ts` asserts that the built `VERSION` equals `package.json`'s version and,
  in the release job, that it is not the `0.0.0` placeholder.

## Releasing a new version

`dev` is branch-protected, so every change lands via pull request with a changeset
(`pnpm changeset`) whose summary starts with a section tag (`[Added]`, `[Fixed]`, …). npm versions are
**immutable**: a number can never be published twice, so each release needs a fresh version.

### Automated release (recommended)

Publishing is automated with **GitHub Actions + npm trusted publishing**
([`.github/workflows/release.yml`](../.github/workflows/release.yml)). No npm token is stored anywhere:
GitHub mints a short-lived OIDC token at publish time, and every package is published with
`--provenance`.

**One-time setup** (npmjs.com → each package → *Settings* → *Trusted Publisher*):

| Field | Value |
|-------|-------|
| Owner | `shyftlabs` |
| Repository | `continuum-js` |
| Workflow name | `release.yml` |
| Environment | `npm` |

**Each release:**

1. On `dev`, run `pnpm version-packages`: `changeset version` bumps every package to the new version
   and writes the per-package `CHANGELOG.md`, then `scripts/release/aggregate-changelog.ts` groups the
   release's entries under `## [x.y.z] — YYYY-MM-DD` in the root [`CHANGELOG.md`](../CHANGELOG.md).
   Land it via PR, then merge `dev` → `main`.
2. Create a GitHub Release with a tag matching the version, e.g. `v2.1.0`:
   ```bash
   git switch main && git pull
   git tag v2.1.0 && git push origin v2.1.0
   ```
   then publish a Release from that tag in the GitHub UI (or `gh release create v2.1.0 --generate-notes`).
3. The workflow runs automatically: it **verifies the tag matches every published package's version**,
   builds, checks that `VERSION` is built in and is not the placeholder, runs `publint` and `attw`,
   packs, and publishes each tarball through OIDC.

The version guard means a `v2.1.1` tag on code still at `2.1.0` fails the build instead of publishing a
mismatched release.

### Pre-releases and dist-tags

While the port is incomplete the repo is in changesets **pre mode** (`.changeset/pre.json`, tag
`alpha`), so versions are `2.1.0-alpha.N`. The release workflow publishes a pre-release to the dist-tag
named by its suffix (`alpha`), so `latest` stays on the last stable release. Pre mode exits
(`pnpm changeset pre exit`) and the line becomes `2.1.0` when parity with Python 2.1.0 is reached: the
parity check (`pnpm parity:check`) and the conformance drift job are both green.

### Manual release (fallback)

If you publish by hand instead of via the workflow:

1. **Bump** with `pnpm version-packages` (never edit the `version` fields by hand).
2. **Check the CHANGELOG entry** under the new `## [x.y.z]` heading in
   [`CHANGELOG.md`](../CHANGELOG.md).
3. **Open a PR** to `dev` and merge it.
4. **Build from the merged branch:**
   ```bash
   git switch main && git pull
   pnpm install --frozen-lockfile
   pnpm build
   CONTINUUM_RELEASE=1 pnpm vitest run --project unit version.test
   ```
5. **Publish** (an npm account with publish rights on the scope and 2FA):
   ```bash
   pnpm -r publish --access public --tag alpha   # --tag latest for a stable release
   ```
6. **Verify** (bypass the npm cache, which can serve older metadata briefly after a publish):
   ```bash
   npm view shyftlabs-continuum-ts@x.y.z version --prefer-online
   npm install --prefer-online "shyftlabs-continuum-ts@x.y.z"
   node -e 'import("shyftlabs-continuum-ts").then((m) => console.log(m.VERSION))'   # -> x.y.z
   ```
7. **Tag it:** `git tag vx.y.z && git push origin vx.y.z`.

A manual publish has no provenance attestation; prefer the workflow.

### Gotchas

- **npm cache:** right after a publish, `npm install` or `npm view` may still answer from
  `~/.npm/_cacache` with the previous metadata. Use `--prefer-online` or pin `@x.y.z` to force the new one.
- **Registry/CDN lag:** the registry's package document is CDN-cached and may lag a minute behind the
  publish, so a just-published version can 404 briefly. Retry instead of republishing.
- **Immutability:** if a published version has a bug, you cannot replace it (npm allows `unpublish` only
  within 72 hours and never lets the number be reused): ship the next patch version, and
  `npm deprecate` the broken one.
- **dist-tags:** publishing a pre-release without `--tag` moves `latest` to it. The workflow always
  passes the tag; do the same by hand. `npm dist-tag ls shyftlabs-continuum-ts` shows where each tag points.
- **One version, all packages:** a fix in one package still releases every package at the new number.
  That is intended: users pin one version for the whole SDK.

## Version scheme

`MAJOR.MINOR.PATCH`:

| Part  | Bump when… |
|-------|------------|
| MAJOR | Backwards-incompatible API changes |
| MINOR | Backwards-compatible new features |
| PATCH | Backwards-compatible bug fixes |

The TypeScript line starts at `2.1.0` to match the Python release it ports, and keeps 2.x semantics:
Python's old "0.x minors may break" note no longer applies. After `2.1.0`, TypeScript versions track
**features**, not Python's numbers: when a Python release adds features, a parity issue tracks them, and
the TypeScript release that ports them is a MINOR bump. Breaking entries in the changelog carry the
`BREAKING:` prefix.

| TypeScript version | Wire-compatible with Python continuum |
|---|---|
| `2.1.0-alpha.N` | `2.1.0` |
