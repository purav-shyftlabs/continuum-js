# @shyftlabs/continuum-headroom

Headroom prompt compression for Continuum (port of `continuum.llm.headroom`): `HeadroomClient` (the
`headroom proxy` sidecar's HTTP API), `HeadroomCompressor` (fail-open/fail-closed policy, per-run
anti-forgery set of issued CCR hashes, retrieve-result protection), the reserved
`continuum_headroom_retrieve` tool (`RETRIEVE_TOOL`) and the per-run scoping helpers
(`useRunCompressorIfEnabled`, `getHeadroomCompressor`, ...).

```bash
npm install @shyftlabs/continuum-headroom
# .env: run the `headroom proxy` sidecar and point Continuum at it
HEADROOM_ENABLED=true
HEADROOM_MODE=endpoint
HEADROOM_API_BASE=http://127.0.0.1:8787
```

The agent runner then compresses bulky tool output per turn; no code change is needed.


Use the sidecar: set `HEADROOM_MODE=endpoint` (and `HEADROOM_API_BASE`, `HEADROOM_API_KEY` if needed).
The in-process mode (`HEADROOM_MODE=local`, the default kept for config parity with Python) wraps a
Python library that has no JavaScript port: `LocalHeadroomClient` always throws, so local mode disables
compression under `HEADROOM_FAIL_OPEN=true` and throws under `false`. `HEADROOM_KOMPRESS_LOCAL` and
`HEADROOM_KOMPRESS_EXECUTION_TIMEOUT_MS` are read but ignored.

Differences from Python: `CompressionStats` fields are camelCase (`tokensBefore`, ...); HTTP errors are
`HeadroomHTTPError {status, url}`; `useRunCompressorIfEnabled(fn)` replaces the `with` block.


Docs: [llm.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/llm.md) · [installation.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/installation.md). Licensed under the Apache License, Version 2.0.
