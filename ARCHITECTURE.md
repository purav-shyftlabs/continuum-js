# continuum-js

Native TypeScript port of the Continuum Python agent framework (`shyftlabs/continuum` v2.1.0, Apache-2.0,
PyPI `shyftlabs-continuum-ts==2.1.0`), at full feature parity, published as small npm packages and executed by
coding agents. Read this file first in every session; it is the project brief and the record of decisions.

Status (2026-12-11): **Phases 0-6 done** (see status log). Next: the owner's live-key pass and human security review; no npm publish before them.

## Folder layout

```
continuum-js/
  ARCHITECTURE.md            this file: brief, decisions, rules, status log
  plan/
    index.html               master plan (phases, 64 work packages, gates, risks, decisions)
    specs/01..08-*.md        file-by-file porting specs, one per module group (~1 MB total)
    src_inventory.json       every Python source file: lines, classes, functions, imports
    tests_inventory.json     every Python test file: lines, test count, modules covered
    inventory.py             regenerates src_inventory.json from a Python checkout
  reference/
    continuum-python/        read-only clone of shyftlabs/continuum at tag v2.1.0 (commit fa2f7de); never edit
```

The TS monorepo itself (`packages/`, `conformance/`, `docs/`, `playground/`, ...) is created in Phase 0 at the
root of this folder, following `plan/specs/08-tests-tooling-docs-playground.md` §5.2.

Open `plan/index.html` in a browser for the master plan (a private published copy also exists; its link is kept outside the repo).

## What is being ported

| Python | Size |
|---|---|
| `src/continuum` | 201 files, 65,576 lines |
| `tests/` | 212 files, 3,006 tests, 58,449 lines (unit 180 files, integration 20, e2e 12) |
| `playground/` | 6 Python apps (17,819 lines) + 2 JS frontends |
| `docs/` | 18 pages + temporal guides + framer site |

Source of truth is GitHub `v2.1.0`. Its `src/continuum` is byte-identical to the PyPI wheel (checked with
`diff -r`; GitHub only adds `evaluation/README.md`). GitHub is used because the wheel has no tests, docs or
playground. Every source file and every test file is named in at least one spec (checked against the inventories).

Module groups and specs:

| Spec | Python area | Lines | WPs | Agent-hours |
|---|---|---|---|---|
| 01 agent-core | agent runner, executor, services, types, config, approval | ~10.0k | 8 | ~70 |
| 02 agent-orchestration | workflow (13 patterns), smart_layer, handoff, trace, persistence | ~10.0k | 7 | ~61 |
| 03 llm-foundation | llm, providers, headroom, security, utils, exceptions, config, logging | 10.1k | 7 | ~176 |
| 04 tools-connectors-cli | tools, MCP, pinning, tool attention, connectors, CLI | ~8.0k | 7 | ~75 |
| 05 session-memory | session (Redis), memory (mem0, scopes, intelligence) | ~8.9k | 8 | 68-89 |
| 06 observability-core | tracing, metrics, Langfuse, container, lifecycle, health | 9.3k | 8 | 47-62 |
| 07 temporal-systemone-eval-root | temporal, system_one, evaluation, package root | ~7.2k | 10 | ~62 |
| 08 tests-tooling-docs-playground | test infra, conformance, CI, docs, playground, scripts | - | 9 | ~370 |

Total ~950 agent-hours (SDK ~580, tooling/docs/playground ~370). Wall clock 6-7 weeks with 8 agents in
parallel; SDK alpha around week 5. Rough token cost 150-400M (the spec phase used 2.3M). Re-estimate after P1.

## Phases (detail and work-package tables in plan/index.html)

| Phase | Weeks | Work packages | Gate |
|---|---|---|---|
| P0 Bootstrap | 1 | 08-WP1/2/3/4/6, 03-WP1, 06-WP1, SPIKE-1 (Laya ONNX), SPIKE-2 (DeepEval TS) | empty core builds ESM+CJS; CI green on Node 22/24, Bun, Deno; drift job runs; spikes written up |
| P1 Foundation | 1-2 | 03-WP2/3, 06-WP2/3, 05-WP1/2, 04-WP1, 02-WP1, 07-WP1/4 | settings parity; pycompat + session conformance green both languages |
| P2 Platform | 2-4 | 03-WP4..7, 06-WP4..6, 04-WP2/3/4/6, 05-WP3/6, 07-WP2/3/5, 08-WP5 | providers pass cassettes; MCP trust/drift green; Redis session interop round trip |
| P3 Agent | 3-5 | 01-WP1..7, 02-WP2/3, 04-WP5/7, 05-WP4/5/7 | single agent end to end on cassettes; streaming events byte-identical; session continues in Python |
| P4 Orchestration | 4-6 | 02-WP4..7, 06-WP7/8, 07-WP6..9, 01-WP8, 05-WP8 | all 13 workflow patterns; traces interchangeable; Temporal on local server |
| P5 Release | 5-6 | 07-WP10, 08-WP9, 08-WP7 (docs, runs all along), REL | parity map 100% mapped; conformance + docs checks green; release dry run |
| P6 Playground | 5-7 | 08-WP8 (6 apps + frontends) | 196 playground tests ported or mapped; each app run once against real services |

Critical path: 03-WP1 core primitives -> 03-WP2 settings/logging -> 03-WP3 security + LLM data model ->
03-WP7 LLMClient -> 01-WP5/6 executor and runner -> 02-WP4..7 orchestrators -> 07-WP10 umbrella.

## Where to start (Phase 0, in this order)

1. 08-WP1 monorepo skeleton at this folder's root (pnpm workspace, tsconfig.base, Biome, tsup preset, vitest
   workspace, changesets, typedoc, package template). `git init` happens here.
2. 03-WP1 core primitives and `pycompat` (generate golden fixtures from the real Python in `reference/`).
3. 06-WP1 async-context primitive (AsyncLocalStorage); logging must adopt it.
4. 08-WP2 test-utils, 08-WP3 parity tooling, 08-WP4 conformance framework, 08-WP6 CI.
5. SPIKE-1: convert the Laya checkpoint to ONNX and compare outputs with Python (target within 0.002).
6. SPIKE-2: confirm DeepEval TS has the 8 metrics used (AnswerRelevancy, Faithfulness, ContextualPrecision,
   ContextualRecall, ContextualRelevancy, Hallucination, Toxicity, GEval) and whether the dataset builders need
   the Synthesizer (not in DeepEval TS yet).

Each work package's spec section lists its files, dependencies and acceptance criteria. Do not start a package
whose dependencies are not merged.

## Ground rules (every agent, every package)

- **Byte-compatible with Python.** Redis session keys and JSON, decision-trace JSON (schema v2), run-state
  format, event types and payloads, tool schemas, error codes and exact messages, env var names and defaults
  stay identical, so Python and JS processes share sessions and traces. Each spec's section 3 lists them.
- **pycompat** reproduces Python formatting where output is shared: `isoformat` timestamps, float repr,
  `json.dumps` spacing, `str.splitlines`, the `re` dialect. Golden fixtures come from running the real Python.
- **fnmatch for tool approval is hand-ported**, not picomatch: it is a security boundary.
- **Conformance suite gates merges**: shared JSON cases in `conformance/` run against Python and TS in CI; a
  drift job fails when either side changes alone.
- **Parity map**: every one of the 3,006 Python tests maps to a TS test or a written exception;
  `pnpm parity:check` fails on an unmapped test. LLM calls replay from shared cassettes, offline, in both suites.
- **Tests check generic invariants with generated data**, never one fixed scenario.
- **Small packages, optional peers**: providers, Redis, mem0, Temporal, Laya, deepeval and transformers.js
  are optional peer dependencies, so `@shyftlabs/continuum-core` stays light and runs on edge runtimes.
- **Tooling**: pnpm workspaces, tsup ESM + CJS, strict tsc, Biome, vitest, changesets, typedoc. CI on Node 22
  and 24, Bun and Deno. Mirror the Python repo's conventions (its AGENTS.md and CONTRIBUTING.md); agent
  instructions for the TS repo go in `AGENTS.md` only. Spec 08 mirrors the upstream layout, which has an
  assistant-specific instructions file and tool folders (`.cursor/`, assistant skills dirs); do not create those here.
- **Repo hygiene**: no AI attribution anywhere (no Co-Authored-By trailers, no AI tool named in repo files or
  commit messages); commit only when asked; never push unless told to push in that turn.
- **`reference/continuum-python` is read-only.** Never edit it. To compare behaviour, run its tests there.

## Agent operating model

- Model: every role (implementer, reviewer on every diff, mechanical work) runs on the same
  single model tier, per owner decision (2026-12-10); this replaced the earlier split by role.
- Laya is out of scope (owner decision, 2026-12-10): SPIKE-1 is not run, no Laya checkpoint is downloaded, and
  the Laya System One backend / `@shyftlabs/continuum-laya-onnx` waits for the owner. Local NLI and Jev/OpenRouter stay.
- No git repository yet (owner decision): `.gitignore` is ready; `git init` waits for the owner.
- Dev/test environment: `docker/dev/Dockerfile` (`continuum-dev:local`) has Node 22 and 24, Bun, Deno, pnpm,
  Python 3.13 and uv; see CONTRIBUTING.md.
- Loop per work package: read its spec section and the Python files it names -> port code and listed tests,
  add conformance cases -> lint, typecheck, tests, conformance until green -> reviewer checks the diff against
  the spec's "behaviour that must be preserved" list -> merge to `dev`.
- 8 implementer lanes in parallel, scheduled by dependencies. One branch per work package; a lane never edits
  another package's files. A person signs off each phase gate.
- Second, adversarial review for security-marked packages: 01-WP2 and 04-WP4 (tool approval: every failure
  path must deny), 03-WP3 (policy, secrets guard), 03-WP5 (untrusted content, byte-exact), 04-WP3 (MCP trust,
  pinning, drift), 05-WP1 and 05-WP7 (session ownership), 06-WP2 (redaction).

## Dependency map (Python -> JS)

| Python | JS | Note |
|---|---|---|
| pydantic, pydantic-settings, dotenv | zod, zod env schema | same env names |
| openai, anthropic, google-genai | openai, @anthropic-ai/sdk, @google/genai | Gemini goes through the OpenAI-compatible path in Python; keep that |
| httpx, aiohttp | fetch / undici | injectable so cassettes replay |
| mcp | @modelcontextprotocol/sdk >= 1.20 | |
| redis | ioredis; Upstash HTTP for edge | |
| tiktoken | js-tiktoken | |
| langfuse (<3) | langfuse JS | |
| mem0ai, qdrant-client, pymilvus | mem0ai, @qdrant/js-client-rest, @zilliz/milvus2-sdk-node | |
| temporalio | @temporalio/* | TS workflow sandbox: split deterministic defs from activities (spec 07 §4) |
| sentence-transformers, cohere | @huggingface/transformers, cohere-ai | scores may differ slightly |
| deepeval | deepeval npm (TS beta 0.9.x, Node >= 22, 47 of 49 metrics, runs locally with own judge key) | no Synthesizer yet |
| ragas | rebuilt on deepeval TS metrics | no JS ragas exists |
| headroom-ai | sidecar HTTP mode only | in-process mode is a Python library |
| laya | ONNX via onnxruntime-node (`@shyftlabs/continuum-laya-onnx`) | SPIKE-1 first |
| laya-mlx | dropped | Apple MLX has no JS runtime; same model runs through Laya ONNX |
| contextvars, asyncio, threads | AsyncLocalStorage, Promise/AbortController, worker_threads | |

## Background decisions (why the plan looks like this)

- **Native TypeScript, not a Rust core with bindings.** Continuum is network-bound orchestration (LLM calls,
  Redis, MCP, Langfuse, Temporal), so Rust gains no speed. It calls user code constantly (tools, guardrails,
  hooks, streamed events), which makes a Rust<->JS bridge the hardest, most bug-prone part. Rust lacks official
  SDKs for Anthropic, Gemini, Langfuse, mem0 and a stable Temporal SDK. Agent frameworks that serve both
  languages keep separate implementations (LangChain/LangChain.js, LlamaIndex/LlamaIndex.TS, OpenAI Agents
  SDK). Rust may later supply optional CPU-only add-ons (token counting, truncation, guardrail scanning, JSON
  repair) as NAPI/WASM packages.
- **Native library, not a JS wrapper over the Python package.** A wrapper needs Python installed beside npm,
  cannot run on edge/serverless/browser, sends every tool call across processes, and is seen as a "Python
  wrapper" by JS developers. A thin `@shyftlabs/continuum-client` over a Continuum server can still ship early as a bridge.
- **Full parity, open source.** The goal is the whole framework for the JS community, not only the parts the
  Continuum Storefront project uses.
- **Version** starts at 2.1.0 to match the Python release it ports.

## Decisions still open (defaults in brackets; plan/index.html §9)

1. npm names: decided 2026-12-11 (owner). The `@continuum` scope belongs to an unrelated org, so the
   umbrella is the unscoped `shyftlabs-continuum-ts` (as on PyPI) and the other packages are `@shyftlabs/continuum-<name>`
2. Repo [this folder becomes `purav-shyftlabs/continuum-js` when pushed]
3. Conformance suite home [`conformance/` here; Python CI checks it out]
4. Playground frontends [move commerce-chat; drop assortment; default taken in 08-WP8g, owner may reverse]
5. Docs site [one per SDK]
6. JSR for Deno [no; Deno uses `npm:` specifiers]
7. Upstream Python PRs: conformance runner, cassette replay, mypy + integration in Python CI, drop unused dev
   deps [propose; the port does not wait on them]

## Status log

- 2026-12-09/10: Analysis and plan. Inventories built, 8 module specs written by parallel reading agents
  (2.3M tokens), master plan published, Python v2.1.0 cloned into `reference/`. No TS code yet.
- 2026-12-10: **Phase 0 (Bootstrap) done**, 21 agents, 2.3M subagent tokens, about 2 h 10 min. 08-WP1, 03-WP1,
  06-WP1, 08-WP2, 08-WP3, 08-WP4, 08-WP6 and SPIKE-2 implemented and passed review (03-WP1 and 08-WP4
  after one fix round). Gate:
  - core builds ESM + CJS, publint and attw: **pass**.
  - lint, typecheck: **pass** on Node 22/24 (in the dev image). Tests: **partial**: 4,998 pass, but one
    test-utils test times out under full load per runtime (`optional.test.ts` on Node/Deno,
    `fake-mcp-server.test.ts` on Bun); green on the host and when run alone. Fixed first in the Phase 1 run.
    Conformance project green on Bun and Deno.
  - conformance drift job: **pass** (runs, no drift; checked on the host venv).
  - spikes: SPIKE-2 **pass** (`plan/spikes/SPIKE-2.md`: all 8 metrics present, pin `deepeval@0.9.26`);
    SPIKE-1 **deferred by owner** (Laya out of scope).
  - deferred (need a push or later phases): GitHub CI run, DCO job, release dry run on a fork, interop round
    trip (needs session/trace, P3), `realLlmClient` fixture (03-WP7). `pnpm parity:check` exits 1 (vitest list
    error); informational job, fixed with the P0 follow-ups.
  - reference/ untouched (an agent's `__pycache__` dirs were removed); no AI attribution; no `.git`.
- 03-WP2 review fixes (2026-12-10):
  - one module identity: vitest aliases `@continuum/<pkg>` to `packages/<pkg>/src/index.ts`; test-utils and
    conformance depend on `@continuum/core` (`workspace:*`) and map it to src with tsconfig `paths`.
  - deviation (spec 03 §1.x `.env`): `.env` is loaded with `process.loadEnvFile` (Node/Bun/Deno built-in, no
    dependency) instead of `dotenv.config({override:false})`; it never overrides set variables but does **no
    `${VAR}` interpolation** (python-dotenv does). Env names match in any casing when the env can be listed.
  - `LOG_CALLSITE=1` implemented (module, funcName, lineno from the stack); setupLogging accepts WARN/FATAL/NOTSET.
- 07-WP1 review fixes (2026-12-10):
  - deviation (spec 07 §2): `SystemOneBackendError` exposes `retryAfter` (camelCase API), not `.retry_after`;
    07-WP2/WP3 backends pass and read `retryAfter`. `ValueError` is exported from `@continuum/system-one` until
    core compat has a shared one. `ChoiceAnswer.probabilities` is a record (integer-like labels iterate
    numerically); the winning label keeps Python's order.
- 2026-12-10: **Phase 1 (Foundation) done**, 31 agents, 4.9M subagent tokens, about 9 h wall clock (about
  5.5 h of it the Mac hibernated on a dead battery). P0 follow-ups, 03-WP2, 03-WP3, 02-WP1, 04-WP1, 05-WP1,
  05-WP2, 06-WP2, 06-WP3, 07-WP1 and 07-WP4 implemented and passed review (03-WP2 and 07-WP1 after one fix
  round). New packages: llm, memory, observability, session, system-one, temporal, tools, trace. Gate:
  - settings parity (131 fields, fixture from real Python), pycompat and session conformance in both
    languages: **pass**. Pending session cases (migration, malformed entries, window trim) owned by 05-WP6.
  - build + publint --strict + attw for all 9 public packages: **pass** (fixed in gate round 1).
  - lint/typecheck/test on Node 22 and 24 in the dev image, unit + conformance on Bun and Deno: **pass**
    (12,364 tests). Node 24 property tests timed out at 10 s under host load; the global `testTimeout` is now
    30 s, and Node 24 then passed 3 of 3 runs.
  - drift job: **pass**. `pnpm parity:check`: **pass**, exit 0, 497 of 3,509 Python tests ported (14.7%).
  - reference/ untouched; no AI attribution; no `.git`.
- 2026-12-10: **Phase 2 (Platform) done**, about 50 agents, about 8M subagent tokens, about 3 h 30 min of active
  time (a 19 min pause excluded). 03-WP4..7, 06-WP4..6, 04-WP2/3/4/6, 05-WP3/6, 07-WP2/3 (local NLI only) and
  07-WP5, 08-WP5 implemented and passed review. New packages: connectors, headroom, llm-openai (with the
  Smart Gateway / Aura `GatewayProvider` and timing probe), llm-anthropic, session-redis. Gate:
  - cassettes: **pass** for all four providers (OpenAI, Anthropic, Gemini, Smart Gateway), replayed offline in
    TS and Python. All 24 cassettes are **synthetic** (no API keys here), made by the real Python providers
    against a stub; marked "re-record in nightly".
  - MCP trust/drift (pinning, trust gate, drift detection): **pass**.
  - Redis session interop round trip (Python writes -> TS reads and the reverse) against a real redis
    container: **pass**.
  - conformance in both languages (12,052 Python cases) and drift job: **pass**. Build + publint --strict +
    attw for all 14 public packages: **pass**.
  - lint/typecheck/test on Node 22 (x2) and Node 24, unit + conformance on Bun and Deno: **pass** (19,977
    tests each). Fixed during the gate: a property test compared -0 and 0 strictly (Python `==` does not);
    version tests rebuilt their package inside the test (now only when dist/ is missing; CI builds first);
    the o200k_harmony tokenizer re-parsed the o200k rank table (now reuses o200k_base's maps, relying on
    js-tiktoken 1.0.21 internals). The gate fix loop was replaced by one parallel fix pass and one final run.
  - `pnpm parity:check`: 1,670 of 3,509 Python tests ported, 88 exceptions (50.1% mapped).
  - Laya out of scope (07-WP3 Laya parts listed as parity exceptions). reference/ untouched; no AI
    attribution; no `.git`.
- 2026-12-10: **Phase 3 (Agent) done**, 34 agents, 6.6M subagent tokens, about 5 h 25 min. 01-WP1..7,
  02-WP2/3, 04-WP5/7, 05-WP4/5/7 and a P3-e2e gate harness implemented; all 15 passed review on the first
  round. New packages: agent, cli, memory-mem0. The gate loop is now one check, one parallel fix pass (one agent
  per failing item) and one final verify. Gate:
  - one agent with tools, memory and Redis sessions runs end to end on cassettes: **pass** (48 synthetic agent
    cassettes: stream/run x plain, tool, multi-tool, tool error, handoff, run error, max turns, 2-turn sessions).
  - streaming events byte-identical to the real Python `run_stream`: **pass** (7 kinds x 3 seeds).
  - session continues across languages (TS turn 1 -> Python turn 2 and the reverse, real redis): **pass**.
  - conformance (17,343 Python cases) + drift; build + publint + attw for all 17 public packages: **pass**.
  - Node 24/22, Bun, Deno: **pass** (27,750 tests each). Fixed in the fix pass: two System One test files without
    `useCleanSystemOneState()`; the `npm pack` CLI test moved to integration; a trace-id leak between tests on
    Node 22; a strict -0 compare on Bun; js-tiktoken's one-time rank-table parse moved to `beforeAll`; source-scan
    lint tests parse only files whose text can match (a version written with escape sequences would no longer
    be caught); `typesVersions` for the agent `handoff` and `system-one-approval` subpaths.
  - `pnpm parity:check`: 2,617 of 3,509 Python tests ported, 84 exceptions (77.0% mapped).
  - reference/ untouched; no AI attribution; no `.git`.
- 2026-12-11: **Phase 4 (Orchestration) done**, 31 workflow agents + 2 fix agents, about 3 h 50 min. 02-WP4..7, 06-WP7/8,
  07-WP6..9, 05-WP8 and 01-WP8 implemented and passed review (05-WP8, 06-WP8 and 02-WP6 after one fix round).
  New packages: evaluation, runtime. The gate's own fix loop was stopped once its findings were known; the
  failures were fixed by parallel agents and checked with one final run. Gate:
  - all 13 workflow patterns run in TS on synthetic cassettes and match the real Python (result + decision
    trace): **pass**. Fixed: the DAG conformance runner used real timers, so a loaded Bun could swap completion
    order; it now drives a virtual clock (the orchestrator is unchanged).
  - decision traces and agent state cross languages through Redis (Python -> TS and the reverse): **pass**.
  - Temporal: agent workflow, human-in-the-loop authorization and worker manager pass on the local
    time-skipping test server from `@temporalio/testing` (7/7). A run against a standalone dev-server
    container was not done.
  - session/memory cross-runtime suite (real Python 2.1.0 + TS on one Redis): **pass**.
  - drift: **pass** after the workflow generator froze its clock (forkable traces had wall-clock timestamps).
  - build, lint, typecheck; Node 24 and Bun: **pass** (30,429 tests each); Node 22 passed in the gate run
    except the clean-state check fixed below; Deno: **pass** after the lifecycle signal tests stub out `Deno`
    so they drive the `process.on` path (the Deno path has its own test).
  - fixed: three System One workflow test files lacked `useCleanSystemOneState()`.
  - `pnpm parity:check`: 3,169 of 3,509 Python tests ported, 84 exceptions (92.7% mapped).
  - reference/ untouched; no AI attribution; no `.git`; no leftover throwaway containers.
- 2026-12-11: **Phase 5 (Release prep) done**, 26 workflow agents, about 1 h 50 min. 07-WP10 (umbrella
  `@continuum/continuum`), 08-WP9 (scripts + CLI parity), 08-WP7 docs (5 lanes) and REL implemented. The umbrella
  root import needed `@temporalio/*` through `connectors/src/temporal.ts`; it now imports from
  `@continuum/temporal/types`. Gate (after one parallel fix pass: typedoc warnings, evaluation subpath types):
  - `pnpm parity:check`: 3,196 of 3,509 ported, 77 exceptions (93.3%); every area outside playground at 100%;
    the 236 pending are the playground (Phase 6) and 27 root tests that import playground apps: **pass**.
  - conformance in both languages (Python 18,369 passed) + drift + interop round trip: **pass**.
  - `pnpm docs:check` (92 tests) and `pnpm docs:api` with warnings as errors: **pass**.
  - umbrella exports match Python `__all__` (156 names); version tests: **pass**.
  - local release dry run (20 packages to 2.1.0-alpha.0, `pnpm publish --dry-run`, tarball checks; repo left
    unchanged, nothing published): **pass**.
  - build, publint --strict and attw --pack on all 20 published packages: **pass**.
  - Node 24 (30,678 tests; integration 90 passed with CI env), Node 22, Bun and Deno: **pass**.
  - hygiene (reference/ clean at the pinned HEAD, no attribution, no secrets, no .env): **pass**.
  - follow-ups fixed after the gate: a stale pending parity entry removed; the settings env-casing test no
    longer breaks when `SESSION_REDIS_HOST` is set in the host env.
- 2026-12-11: **Phase 6 (Playground) done, plus verification (a) and (c)**, 39 workflow agents, about 1 h 45 min.
  The 6 apps (08-WP8a-f) are private `@continuum/playground-*` packages (Hono + MCP SDK); commerce-chat moved
  into the workspace as-is (08-WP8g). Defaults taken (owner may reverse): assortment frontend dropped (spec
  recommendation), commerce-chat not re-wired to a backend. All 7 lanes passed review.
  - `pnpm parity:check`: 3,432 of 3,509 ported + 77 exceptions, **0 pending (100%)**: **pass**.
  - apps: `public/index.html` equals the Python HTML; MCP `tools/list` matches Python-generated fixtures;
    routes and JSON keys checked by each app's tests; `*.live.ts` scripts type-check (not run: no keys): **pass**.
  - verification (c), adversarial audit in 6 areas: 14 findings confirmed with a repro (3 high: principal leak
    across keep-alive requests on Node 22, raw error message with secrets in Langfuse tracebacks and in logged
    stacks; 4 medium: non-string approval patterns skipped the gate, ints above 2^53 changed in tool args,
    tool digests differed from Python for `1.0`/big ints, remote MILVUS_URI treated as local; 7 low). All
    fixed with regression tests. The hand-ported fnmatch matched CPython on 740,000 generated cases.
  - verification (a): integration on Node 24 and Node 22 against throwaway Redis (password + TLS) and Qdrant:
    103 passed, 3 expected-fail, 108 skipped (keys, Milvus SDK, compose) on each: **pass**.
  - conformance both languages (Python 19,040 passed), drift, docs:check: **pass**.
  - Node 24 / Node 22 (32,106 tests + playground), Bun, Deno; build, publint, attw: **pass**.
  - GitHub CI: the first run on the pushed repo failed on clean-checkout issues (no `dist/` before typecheck,
    docs and interop; weak CI Redis password; Python deps for drift; a statsd mock); fixed in two `ci:` commits.
  - hygiene: **pass**. Not done (owner): live-key tests and cassette re-recording, human security review.
- 2026-12-11: npm rename (owner decision; `@continuum` on npm belongs to an unrelated org). The umbrella
  `@continuum/continuum` is now `shyftlabs-continuum-ts` and every other `@continuum/<name>` is
  `@shyftlabs/continuum-<name>` (names in older log lines above are the pre-rename ones). The umbrella is the
  one-install package: it depends on the provider, Redis-session and mem0 packages and on the SDKs of
  Python's base install (`openai`, `@anthropic-ai/sdk` ^0.40.1 shared with mem0ai, `ioredis`, `mem0ai`,
  `@qdrant/js-client-rest`, `langfuse`, `@modelcontextprotocol/sdk`); Temporal, deepeval, Milvus, Upstash and
  Hugging Face stay optional peers. Importing it registers the providers, "redis" and "mem0".
  `scripts/release/check-umbrella-install.ts` packs, npm-installs and runs it against a local LLM stub.
