// The `Recorder` mock transport of test_jev_backend.py / test_jev_openrouter_backend.py: an
// injected `fetch` that records requests and plays scripted replies, else a plausible answer.
import fc from "fast-check";
import { vi } from "vitest";
import { BinaryQuestion, ChoiceQuestion, type Question, ScoreQuestion } from "../../src/index.js";

export type Payload = {
  model: string;
  state: unknown;
  questions: Record<string, { type: string; instructions: unknown; criteria?: unknown }>;
};
export type Body = Record<string, unknown>;
export type Reply = Response | Error | ((payload: Payload) => Response);

export interface Recorded {
  url: string;
  method: string;
  headers: Headers;
  payload: Payload;
}

/** A typed-decision response for whatever was asked; numbers are the test's choice. */
export interface Plausible {
  noul: number;
  /** Weight of the first choice label / score level; the rest share 1 - top. */
  top: number;
  confidence: number;
  model?: string;
  usage?: Record<string, unknown>;
}

export function answersFor(payload: Payload, p: Plausible): Body {
  const answers: Record<string, unknown> = {};
  for (const [qid, q] of Object.entries(payload.questions)) {
    if (q.type === "noul") {
      answers[qid] = { type: "noul", noul: p.noul };
      continue;
    }
    const keys =
      q.type === "choice"
        ? Object.keys(q.criteria as object)
        : (q.criteria as unknown[]).map((_, i) => String(i));
    const rest = (1 - p.top) / (keys.length - 1);
    answers[qid] = {
      type: q.type,
      probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? p.top : rest])),
      confidence: p.confidence,
    };
  }
  return { model: p.model ?? payload.model, answers, usage: p.usage ?? {} };
}

const DEFAULT: Plausible = { noul: 0.82, top: 0.7, confidence: 0.61 };

export interface Recorder {
  fetch: typeof globalThis.fetch;
  requests: Recorded[];
}

export function recorder(replies: Reply[] = [], plausible: Plausible = DEFAULT): Recorder {
  const requests: Recorded[] = [];
  const queue = [...replies];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as Payload;
    requests.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      payload,
    });
    const reply = queue.shift();
    if (reply instanceof Error) throw reply;
    if (typeof reply === "function") return reply(payload);
    return reply ?? Response.json(answersFor(payload, plausible));
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
}

/** An HTTP reply with an optional JSON body and headers. */
export const http = (status: number, body?: unknown, headers?: Record<string, string>): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

// ── generators ──────────────────────────────────────────────────────────────

export const text: fc.Arbitrary<string> = fc.stringMatching(/^[A-Za-z][A-Za-z ,.?']{0,30}$/);
export const qid: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9_]{0,7}$/);
const labels = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 2, maxLength: 5 });
export const prob: fc.Arbitrary<number> = fc.double({ min: 0, max: 1, noNaN: true });

export const binaryArb: fc.Arbitrary<BinaryQuestion> = fc
  .record({ i: text, t: fc.option(text), f: fc.option(text) })
  .map(
    ({ i, t, f }) => new BinaryQuestion({ instructions: i, true_criteria: t, false_criteria: f }),
  );

export const choiceArb: fc.Arbitrary<ChoiceQuestion> = fc
  .record({ i: text, ls: labels, d: fc.array(fc.option(text), { minLength: 5, maxLength: 5 }) })
  .map(
    ({ i, ls, d }) =>
      new ChoiceQuestion({ instructions: i, labels: ls.map((l, n) => [l, d[n] ?? null] as const) }),
  );

export const scoreArb: fc.Arbitrary<ScoreQuestion> = fc
  .record({ i: text, levels: fc.array(text, { minLength: 2, maxLength: 5 }) })
  .map(({ i, levels }) => new ScoreQuestion({ instructions: i, levels }));

export const questionArb: fc.Arbitrary<Question> = fc.oneof(binaryArb, choiceArb, scoreArb);

/** 1-4 questions of any kind under unique IDs. */
export const questionsArb: fc.Arbitrary<Record<string, Question>> = fc
  .uniqueArray(fc.tuple(qid, questionArb), { minLength: 1, maxLength: 4, selector: ([id]) => id })
  .map((pairs) => Object.fromEntries(pairs));

/** One of each kind, as the Python `_q()` fixture. */
export const mixedArb: fc.Arbitrary<Record<string, Question>> = fc
  .tuple(binaryArb, choiceArb, scoreArb)
  .map(([b, c, s]) => ({ urgent: b, team: c, severity: s }));

export const stateArb: fc.Arbitrary<string | Record<string, unknown>> = fc.oneof(
  text,
  fc.dictionary(qid, fc.oneof(text, fc.integer(), fc.boolean())),
);

export const keyArb: fc.Arbitrary<string> = fc.stringMatching(/^[A-Za-z0-9_-]{4,24}$/);
