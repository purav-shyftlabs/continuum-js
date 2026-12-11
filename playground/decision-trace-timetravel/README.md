# Decision-Trace TimeTravel

Port of the Python `playground/decision-trace-timetravel`. The app runs a month-end financial
close in all 9 multi-agent patterns plus handoff. You can rewind, fork and diff any run over the
decision trace.

The materiality threshold is the lever. Every topology gets its verdict from the deterministic
`compute_consolidation(threshold_usd)` MCP tool. The policy starts at $5M, which waives the $2M
D1 misstatement, so the verdict is `CONTROL_ISSUE`. Fork a run with a threshold at or below $2M and
the same tool returns `CLEAN`.

| File | What it is |
|---|---|
| `src/server.ts` | MCP server on :8896 (`/mcp`, streamable HTTP, stateless). Tools: `get_close_data`, `get_materiality_policy`, `get_intercompany`, `assess_materiality`, `compute_consolidation` |
| `src/close.ts` | The close data (3 entities, 7 discrepancies, 2 intercompany items) and the deterministic engine |
| `src/agents.ts`, `src/stages.ts` | `BUILDERS`: sequential, supervised, planning, loop, reflection, parallel, scatter, router, debate, handoff |
| `src/web.ts`, `src/state.ts` | UI and REST on :8087: `GET /status`, `GET /runs`, `GET /trace/{run_id}`, `POST /run`, `POST /fork`, `POST /branch`, `GET /diff?before&after`, `GET /` |
| `src/config.ts`, `src/load-env.ts` | Settings, and the `.env` loader that turns `DECISION_TRACE_*` on |
| `public/index.html` | The UI page, copied verbatim from `web.py` |

## Run

Start Redis and the other services first (`continuum up`). You need `OPENAI_API_KEY` in the
repo-root `.env`; the model is `openai/gpt-4o`.

```bash
pnpm build                                                      # once: apps import @shyftlabs/continuum-* from dist
pnpm --filter @shyftlabs/continuum-playground-decision-trace-timetravel server   # terminal 1: MCP tools on :8896
pnpm --filter @shyftlabs/continuum-playground-decision-trace-timetravel web      # terminal 2: UI on http://localhost:8087
```

## Test

```bash
pnpm --filter @shyftlabs/continuum-playground-decision-trace-timetravel test
```

The tests use a scripted LLM, the in-process MCP server and the in-memory trace store, so they need
no API key and no services. The goldens in `test/fixtures/` come from the real Python app. To
regenerate them, run `test/fixtures/gen_{mcp,agents,web}.py` from the repo root with
`PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src .cache/py/bin/python`.
