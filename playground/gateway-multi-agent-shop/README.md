# Gateway multi-agent shop

Every Continuum workflow mode on a small pet shop, run through the Smart Gateway with per-agent
`gatewayMode` tiers (strict, modest, quality). Port of the Python `playground/gateway-multi-agent-shop`.

## Modes

`sequential`, `parallel`, `loop`, `scatter`, `supervised`, `planner`, `debate`, `reflection`,
`router`, `handoff`, plus four System One modes: `router-system-one`, `loop-system-one`,
`reflection-system-one` and `supervised-system-one`. Each System One mode is the plain workflow with
System One switched on, and every reply ends with what System One decided for it. They use the
backend named in `SYSTEM_ONE_BACKEND` (for example `openrouter:typesafe/jev-1.13` with
`OPENROUTER_API_KEY`); without one they are shown disabled and refuse to run.

## Run

Settings come from the repo-root `.env` (loaded with override semantics; stale gateway exports are
cleared when the file does not set them). Omit `SMART_GATEWAY_URL` to call the provider directly.

```bash
pnpm build                                                          # once: apps import @shyftlabs/continuum-* from dist
pnpm --filter @shyftlabs/continuum-playground-gateway-multi-agent-shop server # MCP server, http://localhost:8890/mcp
pnpm --filter @shyftlabs/continuum-playground-gateway-multi-agent-shop web    # web UI, http://localhost:8082
pnpm --filter @shyftlabs/continuum-playground-gateway-multi-agent-shop cli -- --mode router
```

Web routes: `GET /` (the page), `POST /chat` (`{message, user_id, conversation_id, mode}` →
`{response}`), `GET /status`.

## Tests

```bash
pnpm --filter @shyftlabs/continuum-playground-gateway-multi-agent-shop test
```

`test/workflows*.test.ts` port the Python `test_workflows.py`. `test/web.test.ts` and
`test/server.test.ts` compare the Hono app and the MCP server with fixtures generated from the real
Python app (`test/fixtures/gen_fixtures.py`; rerun it after changing the Python reference).

`scripts/headroom-multiagent.live.ts` is a live demo (needs the Headroom sidecar on :8787, and for
`E2E=1` the MCP server plus LLM keys):

```bash
node --import ../_shared/load-env.ts scripts/headroom-multiagent.live.ts
```
