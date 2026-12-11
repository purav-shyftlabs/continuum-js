# Cassettes

Recorded LLM traffic shared by both test suites, one file per test node:
`<suite>/<test-node-slug>.json` in the `continuum-cassette/1` format of spec 08 §3.5. The Python
suite records; auth headers are stripped and keys redacted at record time, and
`node scripts/conformance/scan-cassettes.ts` fails on anything that slipped through.

| Path | What |
|---|---|
| `providers/<provider>-scenario-NN.json` | One generated scenario per file for OpenAI, Anthropic, Gemini and the Smart Gateway, recorded by the real Python provider. `call` holds the inputs and Python's parsed result (`call.expected`); `match.on` is `["method", "url", "body"]`, so the TS request must canonicalise to the recorded body. Replayed by `conformance/runners/ts/cassettes.test.ts`. |
| `agent/<mode>-<kind>-NN.json`, `agent/session-NN-turnN.json` | Phase 3 gate: one generated agent scenario each (tools, memory, sessions; plain, tool, multi-tool, tool error, handoff, provider error, max turns), recorded by the real Python `AgentRunner` (`conformance/e2e/agent_e2e.py record`; `call.expected` holds the serialized `run_stream` events or the `run()` result). Replayed by `conformance/runners/ts/agent-e2e*.test.ts` and `conformance/runners/python/test_agent_e2e.py`. |
| `workflows/<pattern>-NN.json` | Phase 4 gate: one generated scenario each for the 13 workflow patterns (sequential, parallel, dag, loop, reflection, supervised, scatter, debate, planner single/pool, router llm/rule_based, fork), recorded by the real Python `AgentRunner` (`conformance/e2e/workflow_e2e.py`; the stub reply is a pure function of the request body, so concurrent branches replay in any order). `call.expected` holds the response and the serialized decision trace (and the fork's). Replayed by `conformance/runners/ts/workflow-e2e.test.ts` and `conformance/runners/python/test_workflow_e2e.py`; the fork scenarios also cross Redis in `workflow-trace-interop.test.ts`. |
| `python/_cassettes.py` | Python replay/record helper (`use_cassette(name)`, `CONTINUUM_CASSETTES=replay\|record\|off`). It patches the httpx and httpx2 transports (openai>=3 and anthropic>=2 use httpx2, which respx does not mock). |
| `python/tests-_cassettes.patch` | The upstream PR adding `_cassettes.py` as `tests/_cassettes.py` to the Python repo. |
| `python/record_providers.py` | Records the provider cassettes (`--verify` replays them in Python). |
| `python/stub.py` | The local recording stub used when no API key is set. |

TS side: `cassette(name, { mode })` from `@shyftlabs/continuum-test-utils` returns a `fetch` for the provider
`fetch` option. Re-record everything with `scripts/conformance/record-cassettes.sh` (nightly).

**Synthetic cassettes.** A provider without an API key in the environment is recorded against
`stub.py`, which returns the response shapes the provider documents. Those files carry
`"synthetic": true, "note": "synthetic, re-record in nightly"` in `recorded_with`. They prove the TS
and Python providers send the same request and parse the same response; they do not prove the live
API still answers that way. The nightly job replaces them once the keys are present.
