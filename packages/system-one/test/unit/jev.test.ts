// Ported from tests/unit/system_one/test_jev_backend.py @ continuum 2.1.0 (fa2f7de)
// httpx.MockTransport + Recorder become an injected `fetch` (helpers/jev-recorder.ts); each Python
// example becomes a property over generated questions, answers, keys and states.
import { inspect } from "node:util";
import { pyReprStr } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { JevClassifier, type JevClassifierOptions } from "../../src/backends/jev.js";
import {
  BinaryQuestion,
  ChoiceQuestion,
  createClassifier,
  type Question,
  type ScoreQuestion,
  SystemOneBackendError,
  SystemOneNotConfiguredError,
  SystemOneResponseError,
  SystemOneTimeoutError,
} from "../../src/index.js";
import { defineSystemOneContract } from "../../src/testing.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import {
  http,
  keyArb,
  mixedArb,
  prob,
  qid,
  questionsArb,
  type Recorder,
  type Reply,
  recorder,
  stateArb,
  text,
} from "../helpers/jev-recorder.js";

useCleanSystemOneState();

const ENDPOINT = "https://api.typesafe.test/v1/systemone";
const RUNS = { numRuns: 20 };

function jev(rec: Recorder, options: JevClassifierOptions = {}): JevClassifier {
  const backend = new JevClassifier({
    apiKey: "ts-test-key",
    baseUrl: "https://api.typesafe.test",
    fetch: rec.fetch,
    ...options,
  });
  backend.retryBackoffS = 0;
  return backend;
}

const one = (q: Question = new BinaryQuestion({ instructions: "Is it urgent?" })) => ({ q });
const reject = (p: Promise<unknown>) =>
  p.then(
    () => expect.unreachable("did not throw"),
    (e: unknown) => e as SystemOneBackendError,
  );

describe("TestTheRequest", () => {
  it("test_it_posts_to_the_systemone_endpoint_with_a_bearer_key", async () => {
    await fc.assert(
      fc.asyncProperty(keyArb, fc.constantFrom("", " ", "\t"), mixedArb, async (key, pad, qs) => {
        const rec = recorder();
        await jev(rec, { apiKey: `${pad}${key}${pad}` }).classify("state", qs);
        const req = rec.requests[0];
        expect(req?.url).toBe(ENDPOINT);
        expect(req?.method).toBe("POST");
        expect(req?.headers.get("authorization")).toBe(`Bearer ${key}`);
        expect(req?.headers.get("content-type")).toBe("application/json");
        expect(req?.headers.get("user-agent")).toMatch(/^continuum\//);
      }),
      RUNS,
    );
  });

  it("test_questions_are_translated_to_jevs_vocabulary", async () => {
    await fc.assert(
      fc.asyncProperty(text, stateArb, mixedArb, async (model, state, qs) => {
        const rec = recorder();
        await jev(rec, { model }).classify(state, qs);
        const payload = rec.requests[0]?.payload;
        expect(payload?.model).toBe(model);
        expect(payload?.state).toEqual(state);
        const b = qs.urgent as BinaryQuestion;
        const c = qs.team as ChoiceQuestion;
        const s = qs.severity as ScoreQuestion;
        expect(payload?.questions.urgent).toEqual({
          type: "noul",
          instructions: b.instructions,
          ...(b.true_criteria != null || b.false_criteria != null
            ? { criteria: { true: b.true_criteria, false: b.false_criteria } }
            : {}),
        });
        expect(payload?.questions.team).toEqual({
          type: "choice",
          instructions: c.instructions,
          criteria: Object.fromEntries(c.labels),
        });
        expect(payload?.questions.severity).toEqual({
          type: "score",
          instructions: s.instructions,
          criteria: [...s.levels],
        });
      }),
      RUNS,
    );
  });

  it("test_criteria_are_omitted_when_none_were_given", async () => {
    await fc.assert(
      fc.asyncProperty(qid, text, async (id, instructions) => {
        const rec = recorder();
        await jev(rec).classify("s", { [id]: new BinaryQuestion({ instructions }) });
        expect(rec.requests[0]?.payload.questions[id]).not.toHaveProperty("criteria");
      }),
      RUNS,
    );
  });
});

describe("TestTheResponse", () => {
  it("test_answers_become_raw_distributions", async () => {
    await fc.assert(
      fc.asyncProperty(questionsArb, prob, prob, async (qs, noul, top) => {
        const raw = await jev(recorder([], { noul, top, confidence: 0.5 })).classify("s", qs);
        for (const [id, q] of Object.entries(qs)) {
          const dist = raw.distributions[id];
          if (q instanceof BinaryQuestion) {
            expect(dist).toEqual({ true: noul, false: 1 - noul });
          } else if (q instanceof ChoiceQuestion) {
            const labels = [...q.labels.keys()];
            const rest = (1 - top) / (labels.length - 1);
            expect(dist).toEqual(Object.fromEntries(labels.map((l, i) => [l, i ? rest : top])));
          } else {
            const n = (q as ScoreQuestion).levels.length;
            const rest = (1 - top) / (n - 1);
            expect(dist).toEqual(new Map(Array.from({ length: n }, (_, i) => [i, i ? rest : top])));
          }
        }
      }),
      RUNS,
    );
  });

  it("test_jevs_own_confidence_is_passed_on_as_raw", async () => {
    await fc.assert(
      fc.asyncProperty(mixedArb, prob, async (qs, confidence) => {
        const raw = await jev(recorder([], { noul: 0.5, top: 0.6, confidence })).classify("s", qs);
        expect(raw.raw_confidence).toEqual({ team: confidence, severity: confidence });
      }),
      RUNS,
    );
  });

  it("test_model_and_usage_are_reported", async () => {
    const usageArb = fc.dictionary(qid, fc.option(fc.integer({ min: 0 })));
    await fc.assert(
      fc.asyncProperty(text, usageArb, mixedArb, async (model, usage, qs) => {
        const rec = recorder([], { noul: 0.5, top: 0.6, confidence: 0.1, usage });
        const raw = await jev(rec, { model }).classify("s", qs);
        expect(raw.model).toBe(model);
        expect(raw.usage).toEqual(
          Object.fromEntries(Object.entries(usage).filter(([, v]) => v !== null)),
        );
      }),
      RUNS,
    );
  });

  it("test_a_missing_answer_is_a_response_error", async () => {
    await fc.assert(
      fc.asyncProperty(questionsArb, async (qs) => {
        const reply = http(200, { model: "jev", answers: {}, usage: {} });
        await expect(jev(recorder([reply])).classify("s", qs)).rejects.toThrow(
          SystemOneResponseError,
        );
      }),
      RUNS,
    );
  });

  it("test_an_answer_of_the_wrong_type_is_a_response_error", async () => {
    await fc.assert(
      fc.asyncProperty(qid, fc.constantFrom("score", "choice", "yes", ""), async (id, type) => {
        const reply = http(200, { model: "jev", answers: { [id]: { type, probabilities: {} } } });
        const err = await reject(
          jev(recorder([reply])).classify("s", {
            [id]: new BinaryQuestion({ instructions: "x?" }),
          }),
        );
        expect(err).toBeInstanceOf(SystemOneResponseError);
        expect(err.message).toBe(`Jev returned no noul answer for '${id}'.`);
      }),
      RUNS,
    );
  });

  it("test_a_body_that_is_not_json_is_a_response_error", async () => {
    const notJson = fc.oneof(
      fc.constant(""),
      text.map((t) => `<html>${t}</html>`),
      fc.constant("{"),
    );
    await fc.assert(
      fc.asyncProperty(notJson, async (body) => {
        const err = await reject(jev(recorder([new Response(body)])).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneResponseError);
        expect(err.message).toBe("Jev returned a body that is not JSON.");
      }),
      RUNS,
    );
  });
});

describe("TestFailures", () => {
  it("test_an_auth_failure_is_a_backend_error_and_is_not_retried", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(400, 401, 402, 403, 404, 422), async (status) => {
        const rec = recorder([http(status, { error: "bad key" })]);
        const err = await reject(jev(rec).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect(err.status).toBe(status);
        expect(rec.requests).toHaveLength(1);
      }),
      RUNS,
    );
  });

  it("test_a_rate_limit_is_retried_once_after_retry_after", async () => {
    const header = fc.oneof(
      fc.integer({ min: 0, max: 5 }).map((ms) => ({ "retry-after-ms": String(ms) })),
      fc.constant({ "retry-after": "0" }),
      fc.constant({}),
    );
    const status = fc.constantFrom(408, 429, 500, 502, 503, 504, 524, 529);
    await fc.assert(
      fc.asyncProperty(status, header, async (s, h) => {
        const rec = recorder([http(s, undefined, h)]);
        const raw = await jev(rec).classify("s", one());
        expect(rec.requests).toHaveLength(2);
        expect(raw.distributions).toHaveProperty("q");
      }),
      RUNS,
    );
  });

  it("test_a_second_server_error_gives_up", async () => {
    const status = fc.constantFrom(500, 502, 503, 504, 529);
    await fc.assert(
      fc.asyncProperty(status, status, async (a, b) => {
        const rec = recorder([http(a), http(b)]);
        const err = await reject(jev(rec).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect(err.status).toBe(b);
        expect(rec.requests).toHaveLength(2);
      }),
      RUNS,
    );
  });

  it("test_a_retry_after_beyond_the_timeout_is_not_waited_for", async () => {
    const future = (s: number) => new Date(Date.now() + s * 1000).toUTCString();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 3, max: 3600 }), fc.boolean(), async (secs, asDate) => {
        const rec = recorder([
          http(429, undefined, { "retry-after": asDate ? future(secs) : String(secs) }),
        ]);
        const err = await reject(jev(rec, { timeout: 2.0 }).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect(Math.abs((err.retryAfter as number) - secs)).toBeLessThanOrEqual(
          asDate ? 1.5 : 1e-9,
        );
        expect(rec.requests).toHaveLength(1);
      }),
      RUNS,
    );
  });

  it("test_a_timeout_is_a_timeout_error", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("TimeoutError", "AbortError"), prob, async (name, t) => {
        const timeout = 1 + t * 20;
        const slow = (): Reply => new DOMException("slow", name);
        const rec = recorder([slow(), slow()]);
        const err = await reject(jev(rec, { timeout }).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneTimeoutError);
        expect(err.message).toMatch(/^Jev did not answer within \d+(\.\d+)?(e[+-]\d+)?s\.$/);
        expect(rec.requests).toHaveLength(1);
      }),
      RUNS,
    );
  });

  it("test_a_connection_failure_is_a_backend_error", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (why) => {
        const rec = recorder([new TypeError(why), new TypeError(why)]);
        const err = await reject(jev(rec).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect(err.message).toBe("Could not reach Jev (TypeError).");
        expect(rec.requests).toHaveLength(2);
      }),
      RUNS,
    );
  });

  it("test_an_error_never_carries_the_body_or_the_state", async () => {
    const secret = fc.stringMatching(/^\d{3}-\d{2}-\d{4}$/);
    await fc.assert(
      fc.asyncProperty(secret, fc.constantFrom(400, 401, 422, 500), async (ssn, status) => {
        const rec = recorder([http(status, { echo: `patient SSN ${ssn}` }), http(status)]);
        const err = await reject(jev(rec).classify(`patient SSN ${ssn}`, one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        const rendered = `${err} ${inspect(err)} ${JSON.stringify(err.context)}`;
        expect(rendered).not.toContain(ssn);
      }),
      RUNS,
    );
  });
});

describe("TestConfiguration", () => {
  it("test_a_missing_api_key_fails_at_construction", () => {
    fc.assert(
      fc.property(fc.constantFrom(null, "", "  ", "\t\n"), (key) => {
        overrideSettings({ typesafeApiKey: key });
        expect(() => new JevClassifier()).toThrow(SystemOneNotConfiguredError);
        expect(() => new JevClassifier()).toThrow(
          "The jev backend needs an API key: set TYPESAFE_API_KEY or pass api_key.",
        );
      }),
    );
  });

  it("test_the_key_is_read_from_settings", async () => {
    await fc.assert(
      fc.asyncProperty(keyArb, async (key) => {
        overrideSettings({ typesafeApiKey: key });
        const rec = recorder();
        await new JevClassifier({ fetch: rec.fetch }).classify("s", one());
        expect(rec.requests[0]?.headers.get("authorization")).toBe(`Bearer ${key}`);
      }),
      RUNS,
    );
  });

  it("test_the_key_never_appears_in_repr", () => {
    fc.assert(
      fc.property(keyArb, text, (key, model) => {
        const backend = jev(recorder(), { apiKey: `ts-${key}`, model });
        for (const shown of [String(backend), inspect(backend), JSON.stringify(backend)]) {
          expect(shown).not.toContain(`ts-${key}`);
        }
        expect(String(backend)).toBe(
          `JevClassifier(model=${pyReprStr(model)}, endpoint='${ENDPOINT}')`,
        );
      }),
    );
  });

  it("test_it_declares_itself_remote", () => {
    const backend = jev(recorder());
    expect(backend.capabilities.egress).toBe("remote");
    expect(backend.name).toBe("jev");
  });

  it("test_the_registry_builds_it_from_a_spec", () => {
    fc.assert(
      fc.property(keyArb, fc.stringMatching(/^[a-z0-9][a-z0-9.-]{0,15}$/), (key, model) => {
        overrideSettings({ typesafeApiKey: key });
        const backend = createClassifier(`jev:${model}`);
        expect([backend.name, backend.model]).toEqual(["jev", model]);
        expect(backend).toBeInstanceOf(JevClassifier);
      }),
    );
  });
});

describe("TestJevMeetsTheContract", () => {
  defineSystemOneContract({
    latencyBudgetMs: 200.0, // mock transport: this checks the adapter's own overhead
    makeClassifier: () => jev(recorder()),
    makeFailingClassifier: () => jev(recorder([http(500), http(500)])),
  });
});
