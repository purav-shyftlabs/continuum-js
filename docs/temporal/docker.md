# Temporal — Docker Compose Setup

The `continuum` CLI ships the same `docker-compose.yml` as the Python package (a byte copy, in
`shyftlabs-continuum-ts/cli`). Temporal services belong to its `full` profile, so they don't run by default.

```bash
# Start everything (Redis + Milvus + Langfuse + Temporal)
npx continuum up full

# Lighter tiers, without Temporal
npx continuum up minimal     # SDK Redis + Qdrant
npx continuum up standard    # + Langfuse stack
```

`npx continuum config-path` prints the path of the bundled compose file, if you want to run
`docker compose` yourself.

> **TS difference.** The Python page shows `docker compose --profile temporal`; the 2.1.0 compose
> file has no `temporal` profile. Both CLIs start Temporal with `continuum up full`.

---

## Services

| Service | Image | Host port | Purpose |
|---|---|---|---|
| `postgres-temporal` | `postgres:17` | `127.0.0.1:5434` (`TEMPORAL_POSTGRES_PORT`) | Backing store for Temporal server state |
| `temporal` | `temporalio/auto-setup:1.29.3` | `7233` (`TEMPORAL_PORT`) | Temporal server (gRPC) |
| `temporal-ui` | `temporalio/ui:2.52.1` | `8233` (`TEMPORAL_UI_PORT`) | Web UI for browsing workflows |

The `auto-setup` image initializes the database schema on first start —
no migration step required.

---

## Configuration

`.env` keys read by the framework (identical in both SDKs):

```env
TEMPORAL_ENABLED=true
TEMPORAL_HOST=localhost:7233
TEMPORAL_NAMESPACE=default
TEMPORAL_TASK_QUEUE=orchestrator-agents
TEMPORAL_ENABLE_HUMAN_IN_LOOP=true
TEMPORAL_APPROVAL_TIMEOUT_SECONDS=86400
TEMPORAL_WORKFLOW_EXECUTION_TIMEOUT=604800
TEMPORAL_ACTIVITY_START_TO_CLOSE_TIMEOUT=300
TEMPORAL_ACTIVITY_RETRY_MAX_ATTEMPTS=3
```

Match `TEMPORAL_HOST` to the compose service name from inside other
containers (`temporal:7233`); use `localhost:7233` from the host.
`continuum up full` also writes `TEMPORAL_ENABLED=true` into the managed block of your `.env`.

---

## Common operations

### Open the UI

http://localhost:8233 — search by workflow id, namespace, or status,
and inspect step-by-step event history.

### Tail logs

```bash
npx continuum logs temporal -f
npx continuum logs temporal-ui -f
```

### Reset state (development only)

```bash
npx continuum down -v
npx continuum up full
```

`-v` drops the named volumes, Postgres included — every workflow you ran will be gone (and the
other services' data too). Don't do this in shared environments.

### Multi-namespace

Default namespace is `default`. To create more:

```bash
docker exec orchestrator-temporal temporal operator namespace create --namespace billing
```

Set `TEMPORAL_NAMESPACE=billing` in your `.env` and the framework will
use it.

---

## Health check

```ts
import { checkAllHealth } from "shyftlabs-continuum-ts";

const result = await checkAllHealth();
console.log(result.checks.find((c) => c.name === "temporal")?.toDict());
```

The built-in temporal health probe connects to the gRPC endpoint with `@temporalio/client` and
reports `healthy` / `unhealthy` with latency. With `TEMPORAL_ENABLED=false` it reports `healthy`
with the message `Temporal disabled (TEMPORAL_ENABLED=false)`; without `@temporalio/client`
installed it says so in its message.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `failed to connect: localhost:7233` | Temporal not running | `npx continuum up full` |
| Workflow IDs reused / `WorkflowExecutionAlreadyStartedError` | Same `id` submitted twice | Use a unique id per submission |
| `task_queue` mismatch | Worker and caller use different queues | Align `TEMPORAL_TASK_QUEUE` |
| Slow startup | `auto-setup` schema init on first boot | Wait ~30 s after first `up`; subsequent starts are fast |
| UI shows no workflows | Pointed at wrong namespace | Toggle namespace in the UI header |
| UI not on 8080 | The compose file maps the UI to 8233 | Open http://localhost:8233 or set `TEMPORAL_UI_PORT` |

---

## Gotchas

- **`down -v` is global.** The CLI removes the volumes of every service, not only Temporal's.
- **Host ports are configurable** (`TEMPORAL_PORT`, `TEMPORAL_UI_PORT`, `TEMPORAL_POSTGRES_PORT`); if
  you change `TEMPORAL_PORT`, change `TEMPORAL_HOST` with it.
