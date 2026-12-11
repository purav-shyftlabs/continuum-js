# LeadFlow: AI lead discovery and outreach on Temporal

TypeScript port of the Python `playground/temporal-leadflow` app. One Temporal `AgentWorkflow` per
campaign:

1. three scraper agents run in parallel (`google-maps-agent`, `linkedin-agent`, `web-agent`);
2. `scoring-agent` ranks the leads with `outputSchema` `RankedLeadList`;
3. an approval step waits for a reviewer in the browser (only `approvers`, default `["user"]`);
4. `voice-agent` calls the leads with the mock Twilio tools (`call_lead`, `leave_voicemail`,
   `check_availability`) and hands off to `crm_lookup` with `returnToParent: true`.

The voice agent needs an OpenAI-compatible model: Gemini rejects function_response messages in
handoff history when the target agent has no tools.

## Run

```bash
pnpm build                      # once: @shyftlabs/continuum-* resolve to dist at runtime
continuum up full               # Temporal on localhost:7233
cd playground/temporal-leadflow
pnpm web                        # UI on http://localhost:8085
pnpm web -- --port 8085 --model openai/gpt-4o --temporal-host localhost:7233
```

Routes (same as the Python app): `GET /health`, `POST /campaign`, `GET /campaign/{id}/status`,
`POST /campaign/{id}/approve`, `POST /campaign/{id}/reject`, `GET /campaigns`, `GET /`.

## Layout

| File | Python original |
|---|---|
| `src/config.ts` | `config.py` (`.env` loading is `../_shared/load-env.ts`) |
| `src/schemas.ts` | `schemas.py` |
| `src/agents/{scrapers,scoring,voice}.ts` | `agents/*.py` |
| `src/temporal/campaign.ts`, `src/temporal/worker.ts` | `temporal/*.py` |
| `src/tools/mock-twilio.ts` | `tools/mock_twilio.py` |
| `src/app.ts`, `src/web.ts`, `public/index.html` | `web.py` (the page is extracted verbatim) |

## Tests

```bash
pnpm --filter @shyftlabs/continuum-playground-temporal-leadflow test
```

The Python app has no tests. `test/parity.test.ts` compares the mock Twilio server, the schema
prompt, the lead parser and the workflow input with vectors from the real Python app.
`test/campaign.test.ts` runs two campaigns (approve and reject) through the web app on the
`@temporalio/testing` time-skipping server with a mocked LLM, and checks every response's keys
against the Python app's. Regenerate the vectors with:

```bash
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
  .cache/py/bin/python playground/temporal-leadflow/test/fixtures/generate_python.py
```
