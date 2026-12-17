# @shyftlabs/continuum-headroom

Headroom prompt compression for Continuum: `HeadroomClient` (the `headroom proxy` sidecar's HTTP API),
`HeadroomCompressor` (fail-open/fail-closed policy, per-run anti-forgery set of issued CCR hashes,
retrieve-result protection), the reserved `continuum_headroom_retrieve` tool (`RETRIEVE_TOOL`) and the
per-run scoping helpers (`useRunCompressorIfEnabled`, `getHeadroomCompressor`, ...).

```bash
npm install @shyftlabs/continuum-headroom
# .env: run the `headroom proxy` sidecar and point Continuum at it
HEADROOM_ENABLED=true
HEADROOM_MODE=endpoint
HEADROOM_API_BASE=http://127.0.0.1:8787
```

The agent runner then compresses bulky tool output per turn; no code change is needed.

Notes:

- Use the sidecar: set `HEADROOM_MODE=endpoint` (and `HEADROOM_API_BASE`, `HEADROOM_API_KEY` if
  needed).
- `HEADROOM_MODE=local` (the default) is not available in JavaScript: `LocalHeadroomClient` always
  throws, so local mode disables compression under `HEADROOM_FAIL_OPEN=true` and throws under
  `false`. `HEADROOM_KOMPRESS_LOCAL` and `HEADROOM_KOMPRESS_EXECUTION_TIMEOUT_MS` are read but
  ignored.
- `CompressionStats` fields are camelCase (`tokensBefore`, ...); HTTP errors are
  `HeadroomHTTPError {status, url}`; wrap a run in `useRunCompressorIfEnabled(fn)` to scope a
  compressor to it.

Docs: [llm.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/llm.md) · [installation.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/installation.md). Licensed under the Apache License, Version 2.0.
