# Incident Desk: Headroom end-to-end test rig

TypeScript port of the Python `playground/headroom-compression-incident-desk` rig. It is an
on-call incident-investigation copilot for a fictional `checkout-api` outage, built to exercise
**every path of Continuum's Headroom integration** (Phase 1 compression + Phase 2 CCR retrieval)
against the real sidecar and a real LLM. Each tool emits exactly the payload shape that triggers a
different Headroom transform; every claim is asserted headlessly in `scripts/e2e.live.ts` with
ground truth from `src/data.ts`.

The rig only **consumes** shipped SDK API: nothing in `packages/` changes.

## Run it

```bash
# Terminal 0: the sidecar (a Python tool; offline baseline, from the Python repo root)
cd extensions/headroom && HEADROOM_CCR_BACKEND=memory HEADROOM_OFFLINE=1 \
  HF_HUB_OFFLINE=1 uv run headroom proxy --port 8787

pnpm build                     # once: @shyftlabs/continuum-* resolve to dist at runtime
cd playground/headroom-compression-incident-desk

# needs OPENAI_API_KEY, HEADROOM_ENABLED=true and HEADROOM_MODE=endpoint in the repo-root .env
pnpm e2e                       # headless proof, scenarios 1–8, 10, 11 (spawns the MCP server itself)
KOMPRESS=1 pnpm e2e            # + scenario 9 (Kompress characterization)
pnpm benchmark                 # gross compression per scenario at /v1/compress, no LLM

# or interactively:
pnpm server                    # terminal 1: MCP tools on :8921
pnpm web                       # terminal 2: glassbox UI on :8920
```

`src/env.ts` (loaded with `node --import`) makes the repo-root `.env` authoritative and clears
`HEADROOM_ENABLED` and the gateway vars when `.env` does not set them, as Python's `config.py`
does. Like Python 2.1.0, it does not force `HEADROOM_ENABLED=true` (that line is commented out
there), so set it in `.env`. The TypeScript SDK has no in-process Headroom library, so the default
`HEADROOM_MODE=local` means compression is off: set `HEADROOM_MODE=endpoint` to use the sidecar.
`src/config.ts` preflights the sidecar; a dead sidecar is not fatal (that is scenario 5).

Routes (same methods, paths, port and JSON keys as `web.py`): `GET /`, `GET /sidecar`,
`POST /sidecar-toggle`, `POST /forge`, `POST /chat`, `POST /chat-stream` (NDJSON),
`POST /chat-rag`, `GET /messages-dump`.

## The scenarios

Verified live on the Python rig (sidecar v0.29.0 + gpt-4o-mini); the TypeScript run is part of the
owner's live pass.

| # | Payload → Headroom path | Proves |
|---|---|---|
| 1 | 43 uniform JSON rows → SmartCrusher | Correct count + max-refund extraction **from the compressed view** |
| 2 | ~900 log lines → lossy crush + **CCR** | Model calls `continuum_headroom_retrieve` with the marker hash; needle answered; **anti-doom-loop** held |
| 3 | 20 grep-style runbook hits → search/mixed | Right runbook cited from compressed results, payload actually compressed |
| 4 | `read` tool → **exclusion list** | `router:excluded:tool`: payload untouched ("disk is the source of truth") |
| 5 | dead sidecar → **fail-open** | Run still succeeds, zero compression |
| 6 | fabricated 24-hex hash → **anti-forgery** | "not issued" rejection; sidecar never contacted |
| 7 | scenario 2 via `chatStream` | The **runner** interception path (retrieve never surfaces as a tool event) |
| 8 | two crushed payloads in one run | Hash accumulation; both needles retrieved and answered |
| 9 | ~6k words of prose → Kompress (opt-in) | Warm-gate: passthrough cold, `router:text:<ratio>` once the ML model is warm |
| 10 | runbook text via native `ragContext` (position-7 **system** message) | Same bytes that crush as a tool result pass through **uncompressed**: `router:protected:system_message` |
| 11 | `read` service.yaml → `write` service.yaml → **`ReadLifecycleManager`** | The earlier read goes **STALE** and is replaced by a marker + CCR hash. Deterministic in `scripts/e2e.live.ts` (crafted read→write list, no LLM) |

## Payload-shape rules (probed against `/v1/compress`)

- **JSON**: detection requires a top-level **array**. SmartCrusher handles uniform dict rows; keep
  arrays ≤ the sidecar's `max_items_after_crush` (50) if every row must survive losslessly.
- **Text-heavy JSON** (RAG hits as `[{title, url, snippet}, …]`) passes through 0%-compressed.
  Serve search results **grep-style** (`path:line:text`, ≥30% of lines) to hit the search path.
- **Logs**: the detector matches `ERROR|FAIL|WARN|INFO…` anywhere in a line (10% of lines
  suffices), so paragraph-per-line prose about an outage classifies as LOG. Wrap lines and mind the
  vocabulary if you need TEXT/Kompress routing.
- **Prose** routes to Kompress only when the ML model is **warm**; cold is a silent passthrough.
- **Tools named** `read`/`glob`/`grep`/`write`/`edit` are excluded from content-shape compression
  (`router:excluded:tool`). Separately, `ReadLifecycleManager` still rewrites a `read` output once a
  later `write`/`edit` on the same path makes it **STALE** (scenario 11).

## Three integration boundaries worth remembering

1. **A retrieved original must fit the context window.** Size CCR-retrievable payloads to fit, or
   accept that oversized originals are unrecoverable in one hop (hence ~900-line logs).
2. **Long-term memory can pollute unrelated rigs.** The agent runs with
   `new AgentMemoryConfig({ searchMemories: false, storeMemories: false })`.
3. **A STALE marker assumes a write→read-consistent tool world.** The mock filesystem actually
   mutates: `src/server.ts` keeps one mutable service.yaml, so `write` changes what `read` returns,
   and `write`'s result states the new value.

## Differences from Python

- `src/data.ts` seeds `mulberry32` (FNV-1a of Python's seed strings) instead of Mersenne Twister,
  so the generated rows differ from Python's. `GROUND_TRUTH` is computed from the data and the
  planted values are the same, so it equals Python's exactly.
- `benchmark_results.md` holds the Python run until the TypeScript benchmark runs against a live
  sidecar; `pnpm benchmark` overwrites it and marks it as the TypeScript run.

## Files

| File | Python original | Role |
|---|---|---|
| `src/data.ts` | `data.py` | Seeded generators + `GROUND_TRUTH` + `SERVICE_YAML` fixture |
| `src/server.ts` | `server.py` | MCP tool server on :8921 (6 tools; `read` + `write` share a mutable service.yaml) |
| `src/env.ts`, `src/config.ts` | `config.py` | `.env` guard; sidecar preflight/stats helpers; `IncidentConfig` |
| `src/agent.ts` | `agent.py` | `IncidentAgent`: `chat` + `chatStream` returning the per-turn Headroom glassbox |
| `src/web.ts`, `public/index.html` | `web.py` | Hono glassbox UI on :8920; the page is `HTML_PAGE` extracted verbatim |
| `scripts/e2e.live.ts`, `scripts/e2e-scenarios.ts` | `e2e_test.py` | Headless scenarios 1–11 with hard asserts (exit 1 on failure) |
| `scripts/benchmark.live.ts`, `scripts/payloads.ts` | `benchmark.py` | Token-reduction benchmark, writes `benchmark_results.md` |

## Tests

```bash
pnpm --filter @shyftlabs/continuum-playground-headroom-compression-incident-desk test
```

The Python rig has no pytest file. The vitest suite checks `data.ts` with property tests
(deterministic per seed, `GROUND_TRUTH` consistent with the data) and golden vectors, the MCP
listing and tool results against the real Python FastMCP server, and every web route through the
Hono app with a scripted LLM provider and a stubbed sidecar. Regenerate the Python fixtures with:

```bash
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
  .cache/py/bin/python playground/headroom-compression-incident-desk/test/fixtures/gen_fixtures.py
```
