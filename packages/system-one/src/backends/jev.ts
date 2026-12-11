// Port of continuum/system_one/backends/jev.py: Jev (TypeSafe System One) backend, `jev:<model>`,
// and Jev through OpenRouter, `openrouter:<model>`. Calls the typed-decision endpoint with `fetch`
// (edge-safe); the translation is the shared typed wire format.
//
// Failures: one retry on 408/429/5xx and connection errors, honouring Retry-After/retry-after-ms but
// never sleeping past the call's timeout; a timeout is not retried (the budget is spent). Every
// failure is a SystemOneError, and none carries the response body: a 4xx body can echo the request,
// which is the very state being classified.
import {
  isPlainObject,
  pyFloatRepr,
  pyReprStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import {
  SystemOneBackendError,
  SystemOneNotConfiguredError,
  SystemOneResponseError,
  SystemOneTimeoutError,
} from "../exceptions.js";
import {
  type Question,
  type State,
  SystemOneCapabilities,
  type SystemOneClassifier,
  type SystemOneRawResult,
} from "../types.js";
import { VERSION } from "../version.js";
import { parseAnswers, pyFloat, toWire, type WireQuestion } from "./typed-wire.js";

// 524: an upstream timeout reported by OpenRouter's edge.
const RETRYABLE: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504, 524, 529]);

const STATUS_HINT: Readonly<Record<number, string>> = {
  401: " (the API key was not accepted)",
  402: " (insufficient credits on the account)",
};

/** Where and how a typed-decision backend is reached; the OpenRouter subclass swaps it. */
export interface Vendor {
  readonly name: string;
  readonly defaultModel: string;
  /** Python settings field (error `config_key`); the TS settings property is its camelCase. */
  readonly keySetting: string;
  readonly keyEnv: string;
  readonly baseUrlSetting: string;
  readonly path: string;
  readonly vendor: string;
}

const JEV: Vendor = {
  name: "jev",
  defaultModel: "jev-latest",
  keySetting: "typesafe_api_key",
  keyEnv: "TYPESAFE_API_KEY",
  baseUrlSetting: "typesafe_base_url",
  path: "/v1/systemone",
  vendor: "Jev",
};

const OPENROUTER: Vendor = {
  name: "openrouter",
  defaultModel: "typesafe/jev-1.13",
  keySetting: "openrouter_api_key",
  keyEnv: "OPENROUTER_API_KEY",
  baseUrlSetting: "openrouter_base_url",
  path: "/alpha/decisions",
  vendor: "OpenRouter",
};

const camel = (s: string): string => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const setting = (field: string): unknown =>
  (settings as unknown as Record<string, unknown>)[camel(field)];

/** Options for {@link JevClassifier}. */
export interface JevClassifierOptions {
  model?: string | null;
  apiKey?: string | null;
  baseUrl?: string | null;
  /** Seconds; defaults to `SYSTEM_ONE_TIMEOUT_SECONDS`. */
  timeout?: number | null;
  /** Injected transport (tests, custom agents); defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

const now = (): number => performance.now() / 1000;
const sleep = (s: number): Promise<void> => new Promise((r) => setTimeout(r, s * 1000));

/** TypeSafe's Jev as a System One backend. Remote: state leaves the host. */
export class JevClassifier implements SystemOneClassifier {
  static {
    // util.inspect shows the Python-style repr.
    Object.defineProperty(JevClassifier.prototype, Symbol.for("nodejs.util.inspect.custom"), {
      value(this: JevClassifier) {
        return this.toString();
      },
    });
  }
  readonly capabilities: SystemOneCapabilities = new SystemOneCapabilities({
    question_types: ["binary", "choice", "score"],
    max_questions: null,
    structured_state: true,
    egress: "remote",
    calibrated: true, // TypeSafe's claim (RL-calibrated), not verified by the SDK
  });
  /** Delay before the single retry when the server gives no Retry-After. */
  retryBackoffS = 0.25;
  readonly model: string;
  readonly endpoint: string;
  readonly timeout: number;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;

  constructor(options: JevClassifierOptions = {}) {
    const v = this.vendorInfo;
    // Each backend reads only its own key: a TypeSafe key sent to OpenRouter, or the reverse,
    // would hand one vendor's credential to the other.
    const key = options.apiKey || (setting(v.keySetting) as string | null | undefined);
    if (!key || !pyStrip(key)) {
      throw new SystemOneNotConfiguredError(
        `The ${v.name} backend needs an API key: set ${v.keyEnv} or pass api_key.`,
        { configKey: v.keySetting },
      );
    }
    this.model = options.model || v.defaultModel;
    this.#apiKey = pyStrip(key);
    const base = options.baseUrl || String(setting(v.baseUrlSetting));
    this.endpoint = `${base.replace(/\/+$/, "")}${v.path}`;
    this.timeout = Number(options.timeout || settings.systemOneTimeoutSeconds);
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Overridden by subclasses; a getter so the base constructor already sees the subclass's. */
  protected get vendorInfo(): Vendor {
    return JEV;
  }

  get name(): string {
    return this.vendorInfo.name;
  }

  toString(): string {
    return `${this.constructor.name}(model=${pyReprStr(this.model)}, endpoint=${pyReprStr(this.endpoint)})`;
  }

  async classify(state: State, questions: Record<string, Question>): Promise<SystemOneRawResult> {
    const vendor = this.vendorInfo.vendor;
    const wire = Object.fromEntries(
      Object.entries(questions).map(([qid, q]) => [qid, toWire(qid, q, { vendor })]),
    );
    const body = await this.post({ model: this.model, state, questions: wire });
    return parseAnswers(body, questions, this.model, { vendor });
  }

  private async post(payload: {
    model: string;
    state: State;
    questions: Record<string, WireQuestion>;
  }): Promise<unknown> {
    const deadline = now() + this.timeout;
    const init = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.#apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": `continuum/${VERSION}`,
      },
      body: toJson(payload),
    };
    for (const attempt of [1, 2]) {
      const remaining = deadline - now();
      let response: Response;
      let text: string;
      try {
        const signal = AbortSignal.timeout(Math.ceil(Math.max(0.1, remaining) * 1000));
        response = await this.#fetch(this.endpoint, { ...init, signal });
        text = await response.text();
      } catch (e) {
        const name = (e as { name?: unknown } | null)?.name;
        const err = e instanceof Error ? e : null;
        if (name === "TimeoutError" || name === "AbortError") {
          throw new SystemOneTimeoutError(
            `Jev did not answer within ${pyFloatRepr(this.timeout)}s.`,
            { backend: this.name, originalError: err },
          );
        }
        if (attempt === 1 && canWait(this.retryBackoffS, deadline)) {
          await sleep(this.retryBackoffS);
          continue;
        }
        throw new SystemOneBackendError(`Could not reach Jev (${String(name ?? "Error")}).`, {
          backend: this.name,
          originalError: err,
        });
      }

      if (response.ok) {
        try {
          return JSON.parse(text);
        } catch {
          throw new SystemOneResponseError("Jev returned a body that is not JSON.");
        }
      }

      const retryAfter = parseRetryAfter(response.headers);
      if (RETRYABLE.has(response.status) && attempt === 1) {
        const delay = retryAfter ?? this.retryBackoffS;
        if (canWait(delay, deadline)) {
          await sleep(delay);
          continue;
        }
      }
      const rid = response.headers.get("x-typesafe-request-id");
      throw new SystemOneBackendError(
        // the body is deliberately never included
        `${this.vendorInfo.vendor} returned HTTP ${response.status}` +
          (rid ? ` (request_id=${rid})` : "") +
          (STATUS_HINT[response.status] ?? "") +
          ".",
        { backend: this.name, status: response.status, retryAfter },
      );
    }
    throw new Error("unreachable");
  }
}

/**
 * Jev through OpenRouter's Decisions API: `openrouter:typesafe/jev-1.13`. Same typed-decision
 * format as TypeSafe's `/v1/systemone` on the alpha route `POST /api/alpha/decisions`, with an
 * OpenRouter key (`OPENROUTER_API_KEY`). OpenRouter answers with a dated snapshot
 * (`typesafe/jev-1.13-20260917`), reported as the model, along with `usage.cost`.
 */
export class JevOpenRouterClassifier extends JevClassifier {
  protected override get vendorInfo(): Vendor {
    return OPENROUTER;
  }
}

function canWait(delay: number, deadline: number): boolean {
  return delay + 0.1 < deadline - now();
}

const finiteNonNegative = (raw: string): number | null => {
  const n = pyFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Seconds the server asked to wait, from retry-after-ms or retry-after. */
function parseRetryAfter(headers: Headers): number | null {
  const rawMs = headers.get("retry-after-ms");
  if (rawMs !== null) {
    try {
      const ms = finiteNonNegative(rawMs);
      if (ms !== null) return ms / 1000;
    } catch {
      // not a number: fall through to retry-after
    }
  }
  const raw = headers.get("retry-after");
  if (raw === null) return null;
  try {
    return finiteNonNegative(raw);
  } catch {
    // not a number: try an HTTP date
  }
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, (at - Date.now()) / 1000);
}

/** JSON body (httpx: compact separators); a Map is an object in insertion order. */
function toJson(v: unknown): string {
  const pairs = (entries: [unknown, unknown][]) =>
    entries
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${JSON.stringify(String(k))}:${toJson(x)}`)
      .join(",");
  if (v instanceof Map) return `{${pairs([...v])}}`;
  if (Array.isArray(v)) return `[${v.map(toJson).join(",")}]`;
  if (isPlainObject(v)) return `{${pairs(Object.entries(v))}}`;
  return JSON.stringify(v) ?? "null";
}
