// Ported from tests/unit/system_one/test_jev_openrouter_backend.py @ continuum 2.1.0 (fa2f7de)
// Jev through OpenRouter's Decisions API, against an injected `fetch` (helpers/jev-recorder.ts).
// Replies follow OpenRouter's documented shape: a dated snapshot model and `usage.cost`.
import { inspect } from "node:util";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type JevClassifierOptions, JevOpenRouterClassifier } from "../../src/backends/jev.js";
import {
  BinaryQuestion,
  type ChoiceQuestion,
  createClassifier,
  egressResource,
  type Question,
  type ScoreQuestion,
  SystemOneBackendError,
  SystemOneNotConfiguredError,
} from "../../src/index.js";
import { defineSystemOneContract } from "../../src/testing.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";
import {
  http,
  keyArb,
  mixedArb,
  type Plausible,
  prob,
  qid,
  type Recorder,
  recorder,
  stateArb,
  text,
} from "../helpers/jev-recorder.js";

useCleanSystemOneState();

const ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
const RUNS = { numRuns: 20 };
const snapshot = fc.stringMatching(/^typesafe\/jev-1\.\d{1,2}-20\d{6}$/);
const documented = fc.record({
  noul: prob,
  top: prob,
  confidence: prob,
  model: snapshot,
  usage: fc.record({
    cost: fc.double({ min: 0, max: 1, noNaN: true }),
    input_tokens: fc.nat(),
    output_tokens: fc.nat(),
  }),
}) as fc.Arbitrary<Plausible>;

function or(rec: Recorder, options: JevClassifierOptions = {}): JevOpenRouterClassifier {
  const backend = new JevOpenRouterClassifier({
    apiKey: "sk-or-v1-test",
    fetch: rec.fetch,
    ...options,
  });
  backend.retryBackoffS = 0;
  return backend;
}

const one = (): Record<string, Question> => ({
  q: new BinaryQuestion({ instructions: "x?", true_criteria: "a", false_criteria: "b" }),
});
const reject = (p: Promise<unknown>) =>
  p.then(
    () => expect.unreachable("did not throw"),
    (e: unknown) => e as SystemOneBackendError,
  );

describe("TestTheRequest", () => {
  it("test_it_posts_to_the_decisions_route_with_the_openrouter_key", async () => {
    await fc.assert(
      fc.asyncProperty(keyArb, mixedArb, async (key, qs) => {
        const rec = recorder();
        await or(rec, { apiKey: `sk-or-v1-${key}` }).classify("state", qs);
        expect(rec.requests[0]?.url).toBe(ENDPOINT);
        expect(rec.requests[0]?.headers.get("authorization")).toBe(`Bearer sk-or-v1-${key}`);
      }),
      RUNS,
    );
  });

  it("test_the_default_model_is_openrouters_jev_id", async () => {
    await fc.assert(
      fc.asyncProperty(mixedArb, async (qs) => {
        const rec = recorder();
        await or(rec).classify("s", qs);
        expect(rec.requests[0]?.payload.model).toBe("typesafe/jev-1.13");
      }),
      RUNS,
    );
  });

  it("test_questions_use_the_same_typed_format_as_typesafe", async () => {
    await fc.assert(
      fc.asyncProperty(stateArb, mixedArb, async (state, qs) => {
        const rec = recorder();
        await or(rec).classify(state, qs);
        const payload = rec.requests[0]?.payload;
        expect(payload?.state).toEqual(state);
        expect(payload?.questions.team?.criteria).toEqual(
          Object.fromEntries((qs.team as ChoiceQuestion).labels),
        );
        expect(payload?.questions.severity?.criteria).toEqual([
          ...(qs.severity as ScoreQuestion).levels,
        ]);
      }),
      RUNS,
    );
  });

  it("test_a_yes_no_question_without_criteria_is_sent_without_them", async () => {
    await fc.assert(
      fc.asyncProperty(qid, text, async (id, instructions) => {
        const rec = recorder();
        await or(rec).classify("s", { [id]: new BinaryQuestion({ instructions }) });
        expect(rec.requests[0]?.payload.questions[id]).not.toHaveProperty("criteria");
      }),
      RUNS,
    );
  });

  it("test_criteria_that_were_given_are_sent_unchanged", async () => {
    const side = fc.option(text, { nil: undefined });
    const given = fc.tuple(side, side).filter(([t, f]) => t !== undefined || f !== undefined);
    await fc.assert(
      fc.asyncProperty(given, async ([t, f]) => {
        const rec = recorder();
        const q = new BinaryQuestion({
          instructions: "Is it spam?",
          true_criteria: t,
          false_criteria: f,
        });
        await or(rec).classify("s", { q });
        expect(rec.requests[0]?.payload.questions.q?.criteria).toEqual({
          true: t ?? null,
          false: f ?? null,
        });
      }),
      RUNS,
    );
  });
});

describe("TestTheResponse", () => {
  it("test_the_documented_response_parses", async () => {
    await fc.assert(
      fc.asyncProperty(mixedArb, documented, async (qs, reply) => {
        const raw = await or(recorder([], reply)).classify("s", qs);
        expect(raw.distributions.urgent).toEqual({ true: reply.noul, false: 1 - reply.noul });
        const firstLabel = [...(qs.team as ChoiceQuestion).labels.keys()][0] as string;
        expect((raw.distributions.team as Record<string, number>)[firstLabel]).toBe(reply.top);
        expect((raw.distributions.severity as Map<number, number>).get(0)).toBe(reply.top);
      }),
      RUNS,
    );
  });

  it("test_the_dated_snapshot_is_reported_as_the_model", async () => {
    await fc.assert(
      fc.asyncProperty(mixedArb, documented, async (qs, reply) => {
        const raw = await or(recorder([], reply)).classify("s", qs);
        expect(raw.model).toBe(reply.model);
      }),
      RUNS,
    );
  });

  it("test_cost_is_kept_in_usage", async () => {
    await fc.assert(
      fc.asyncProperty(mixedArb, documented, async (qs, reply) => {
        const raw = await or(recorder([], reply)).classify("s", qs);
        expect(raw.usage).toEqual(reply.usage);
      }),
      RUNS,
    );
  });
});

describe("TestFailures", () => {
  it("test_insufficient_credits_is_a_clear_backend_error_and_not_retried", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(fc.stringMatching(/^[a-z0-9-]{1,20}$/)), async (rid) => {
        const body = { error: { code: 402, message: "Insufficient credits." } };
        const headers: Record<string, string> = rid ? { "x-typesafe-request-id": rid } : {};
        const rec = recorder([http(402, body, headers)]);
        const err = await reject(or(rec).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect(err.status).toBe(402);
        expect(err.message).toBe(
          `OpenRouter returned HTTP 402${rid ? ` (request_id=${rid})` : ""} (insufficient credits on the account).`,
        );
        expect(rec.requests).toHaveLength(1);
      }),
      RUNS,
    );
  });

  it("test_an_upstream_timeout_524_is_retried_once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(524, 529, 503), async (status) => {
        const rec = recorder([http(status, { error: { code: status } })]);
        const raw = await or(rec).classify("s", one());
        expect(rec.requests).toHaveLength(2);
        expect(raw.distributions).toHaveProperty("q");
      }),
      RUNS,
    );
  });

  it("test_an_unknown_key_is_an_auth_error", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (message) => {
        const rec = recorder([http(401, { error: { code: 401, message } })]);
        const err = await reject(or(rec).classify("s", one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect(err.status).toBe(401);
        expect(err.message).toBe("OpenRouter returned HTTP 401 (the API key was not accepted).");
      }),
      RUNS,
    );
  });

  it("test_an_error_never_carries_the_body_or_the_state", async () => {
    const secret = fc.stringMatching(/^\d{3}-\d{2}-\d{4}$/);
    await fc.assert(
      fc.asyncProperty(secret, async (ssn) => {
        const rec = recorder([http(400, { echo: `SSN ${ssn}` })]);
        const err = await reject(or(rec).classify(`SSN ${ssn}`, one()));
        expect(err).toBeInstanceOf(SystemOneBackendError);
        expect(`${err} ${inspect(err)} ${JSON.stringify(err.context)}`).not.toContain(ssn);
      }),
      RUNS,
    );
  });
});

describe("TestConfiguration", () => {
  it("test_a_missing_key_names_openrouter_api_key", () => {
    fc.assert(
      fc.property(fc.constantFrom(null, "", " "), (key) => {
        overrideSettings({ openrouterApiKey: key });
        expect(() => new JevOpenRouterClassifier()).toThrow(SystemOneNotConfiguredError);
        expect(() => new JevOpenRouterClassifier()).toThrow("OPENROUTER_API_KEY");
      }),
    );
  });

  it("test_the_key_is_read_from_settings", async () => {
    await fc.assert(
      fc.asyncProperty(keyArb, async (key) => {
        overrideSettings({ openrouterApiKey: `sk-or-v1-${key}` });
        const rec = recorder();
        await new JevOpenRouterClassifier({ fetch: rec.fetch }).classify("s", one());
        expect(rec.requests[0]?.headers.get("authorization")).toBe(`Bearer sk-or-v1-${key}`);
      }),
      RUNS,
    );
  });

  it("test_the_typesafe_key_is_not_used", () => {
    fc.assert(
      fc.property(keyArb, (key) => {
        overrideSettings({ openrouterApiKey: null, typesafeApiKey: `ts-${key}` });
        expect(() => new JevOpenRouterClassifier()).toThrow(SystemOneNotConfiguredError);
      }),
    );
  });

  it("test_the_key_never_appears_in_repr", () => {
    fc.assert(
      fc.property(keyArb, (key) => {
        const backend = or(recorder(), { apiKey: `sk-or-v1-${key}` });
        for (const shown of [String(backend), inspect(backend), JSON.stringify(backend)]) {
          expect(shown).not.toContain(`sk-or-v1-${key}`);
        }
      }),
    );
  });

  it("test_it_declares_itself_remote", () => {
    const backend = or(recorder());
    expect(backend.capabilities.egress).toBe("remote");
    expect(backend.name).toBe("openrouter");
  });

  it("test_the_registry_builds_it_from_a_spec", () => {
    fc.assert(
      fc.property(keyArb, snapshot, (key, model) => {
        overrideSettings({ openrouterApiKey: `sk-or-v1-${key}` });
        const backend = createClassifier(`openrouter:${model}`);
        expect([backend.name, backend.model]).toEqual(["openrouter", model]);
      }),
    );
  });

  it("test_the_egress_resource_names_openrouter", () => {
    fc.assert(
      fc.property(fc.option(snapshot, { nil: undefined }), (model) => {
        const backend = or(recorder(), { model });
        expect(egressResource(backend)).toBe(
          `system_one:remote:openrouter:${model ?? "typesafe/jev-1.13"}`,
        );
      }),
    );
  });
});

describe("TestJevOpenRouterMeetsTheContract", () => {
  defineSystemOneContract({
    latencyBudgetMs: 200.0, // mock transport: the adapter's own overhead
    makeClassifier: () => or(recorder()),
    makeFailingClassifier: () => or(recorder([http(500), http(500)])),
  });
});
