// New tests (spec 03 section 5.3): toString/toDict redaction, reporter hook, LangfuseError not
// reported, wrapException, literal class names, defaults, and the PolicyDenied brand.
import { inspect } from "node:util";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentError,
  ConfigurationError,
  ErrorCategory,
  ErrorSeverity,
  getErrorReporter,
  InputBlockedError,
  InsecureConfigurationError,
  isPolicyDenied,
  LangfuseError,
  ModelAccessDeniedError,
  NetworkError,
  ObservabilityError,
  OrchestratorError,
  PolicyDeniedError,
  ProviderError,
  pyIsoformat,
  pyRepr,
  setErrorReporter,
  TracingError,
  ValidationError,
  wrapException,
} from "../../src/index.js";

const DEFAULTS = [
  [
    OrchestratorError,
    "OrchestratorError",
    "An error occurred in the Orchestrator SDK",
    "ORCHESTRATOR_ERROR",
    "internal",
    "high",
  ],
  [
    ConfigurationError,
    "ConfigurationError",
    "Configuration error",
    "CONFIG_ERROR",
    "configuration",
    "high",
  ],
  [
    InsecureConfigurationError,
    "InsecureConfigurationError",
    "Insecure credential configuration",
    "INSECURE_CONFIG",
    "authentication",
    "critical",
  ],
  [
    ValidationError,
    "ValidationError",
    "Validation error",
    "VALIDATION_ERROR",
    "validation",
    "medium",
  ],
  [
    InputBlockedError,
    "InputBlockedError",
    "Input blocked by security policy",
    "INPUT_BLOCKED",
    "validation",
    "high",
  ],
  [
    ObservabilityError,
    "ObservabilityError",
    "Observability error",
    "OBSERVABILITY_ERROR",
    "observability",
    "medium",
  ],
  [LangfuseError, "LangfuseError", "Langfuse error", "LANGFUSE_ERROR", "observability", "medium"],
  [TracingError, "TracingError", "Tracing error", "TRACING_ERROR", "observability", "medium"],
  [NetworkError, "NetworkError", "Network error", "NETWORK_ERROR", "network", "high"],
  [ProviderError, "ProviderError", "Provider error", "PROVIDER_ERROR", "provider", "high"],
] as const;

const secret = fc.stringMatching(/^sk-[a-zA-Z0-9]{20,30}$/);

describe("exceptions", () => {
  afterEach(() => setErrorReporter(null));

  it.each(DEFAULTS)("%o defaults", (Cls, name, message, code, category, severity) => {
    const e = new Cls();
    expect([e.name, e.message, e.errorCode, e.category, e.severity]).toEqual([
      name,
      message,
      code,
      category,
      severity,
    ]);
    expect(e).toBeInstanceOf(OrchestratorError);
    expect(e).toBeInstanceOf(Error);
    expect(new Cls("").message).toBe(message); // `message or default`
  });

  it("enum values match the Python wire strings", () => {
    expect(Object.values(ErrorCategory)).toEqual([
      "configuration",
      "authentication",
      "rate_limit",
      "timeout",
      "validation",
      "network",
      "provider",
      "internal",
      "observability",
      "unknown",
    ]);
    expect(Object.values(ErrorSeverity)).toEqual(["low", "medium", "high", "critical"]);
  });

  it("toString and toDict redact secrets in message, context and cause", () => {
    fc.assert(
      fc.property(
        secret,
        fc.string({ minLength: 1 }).filter((s) => !/sk-|Bearer/.test(s)),
        (sk, plain) => {
          const cause = new TypeError(`boom ${sk}`);
          const e = new OrchestratorError(`msg ${sk} ${plain}`, {
            context: { api_key: sk, note: plain },
            originalError: cause,
            traceId: "t1",
          });
          const s = e.toString();
          expect(s).not.toContain(sk);
          expect(s.startsWith(`[ORCHESTRATOR_ERROR] msg [REDACTED] ${plain}`)).toBe(true);
          expect(s).toContain(` | Context: api_key=****${sk.slice(-4)}, note=${plain}`);
          expect(s.endsWith(" | Caused by: TypeError: boom [REDACTED]")).toBe(true);
          const d = e.toDict();
          expect(Object.keys(d)).toEqual([
            "error_type",
            "message",
            "error_code",
            "category",
            "severity",
            "timestamp",
            "context",
            "trace_id",
            "original_error",
          ]);
          expect(JSON.stringify(d)).not.toContain(sk);
          expect(d.timestamp).toBe(pyIsoformat(e.timestamp.getTime() * 1000));
          expect(d.original_error).toEqual({ type: "TypeError", message: "boom [REDACTED]" });
          expect(e.cause).toBe(cause);
        },
      ),
    );
  });

  it("names a cause by its class when the SDK error never set `name` (Python type(e).__name__)", () => {
    const ident = fc.stringMatching(/^[A-Z][A-Za-z0-9]{0,20}$/).filter((n) => n !== "Error");
    fc.assert(
      fc.property(ident, fc.boolean(), fc.stringMatching(/^[a-z ]{1,20}$/), (cls, named, m) => {
        // Like openai's AuthenticationError: a subclass that leaves `name` as "Error".
        const Ctor = { [cls]: class extends Error {} }[cls] as new (m: string) => Error;
        const cause = new Ctor(m);
        if (named) cause.name = `${cls}Named`;
        const want = named ? `${cls}Named` : cls;
        const e = new OrchestratorError("x", { originalError: cause });
        expect(e.toString().endsWith(` | Caused by: ${want}: ${m}`)).toBe(true);
        expect((e.toDict().original_error as { type: string }).type).toBe(want);
      }),
    );
    expect(
      new OrchestratorError("x", { originalError: new Error("p") }).toDict().original_error,
    ).toEqual({
      type: "Error",
      message: "p",
    });
  });

  it("repr mirrors Python __repr__ and is what util.inspect shows", () => {
    fc.assert(
      fc.property(fc.string(), (m) => {
        const e = new ValidationError(m || "x");
        const want = `ValidationError(message=${pyRepr(e.message)}, error_code='VALIDATION_ERROR', category='validation', severity='medium')`;
        expect(e.repr()).toBe(want);
        expect(inspect(e)).toBe(want);
      }),
    );
  });

  it("the reporter fires from the constructor; failures are swallowed; LangfuseError is not reported", () => {
    const reporter = vi.fn();
    setErrorReporter(reporter);
    expect(getErrorReporter()).toBe(reporter);
    const e = new NetworkError("down", { url: "http://x", statusCode: 0 });
    expect(reporter).toHaveBeenCalledWith(e);
    expect(e.context).toEqual({ url: "http://x" }); // status_code 0 is falsy, dropped
    new LangfuseError("lf");
    new ConfigurationError("c", { shouldReport: false });
    expect(reporter).toHaveBeenCalledOnce();
    new LangfuseError("lf", { shouldReport: true });
    expect(reporter).toHaveBeenCalledTimes(2);
    setErrorReporter(() => {
      throw new Error("reporter broke");
    });
    expect(() => new ProviderError("p")).not.toThrow();
  });

  it("context folding follows Python truthiness and reuses a non-empty caller dict", () => {
    fc.assert(
      fc.property(fc.anything(), fc.string(), (value, s) => {
        const ctx = { keep: 1 };
        const e = new ValidationError("v", { field: s, value, expected: s, context: ctx });
        expect(e.context).toBe(ctx);
        expect("field" in ctx).toBe(s !== "");
        expect("value" in ctx).toBe(value !== null && value !== undefined);
        const empty = {};
        expect(new ConfigurationError("c", { context: empty, configKey: s }).context).not.toBe(
          empty,
        );
      }),
    );
  });

  it("wrapException returns OrchestratorErrors unchanged and wraps anything else", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (m) => {
        const own = new ProviderError(m);
        expect(wrapException(own, ValidationError)).toBe(own);
        const orig = new RangeError(m);
        const w = wrapException(orig, ValidationError, null, { field: "f" });
        expect(w).toBeInstanceOf(ValidationError);
        expect([w.message, w.originalError, w.context.field]).toEqual([m, orig, "f"]);
        expect(wrapException(orig).name).toBe("OrchestratorError");
      }),
    );
  });

  it("ModelAccessDeniedError copies agent/exceptions.py and carries the PolicyDenied brand", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.option(fc.string()),
        fc.option(fc.string()),
        fc.string(),
        (model, policyName, subject, denialMessage) => {
          const e = new ModelAccessDeniedError({
            model,
            policyName,
            subject,
            denialMessage,
            runId: "r",
          });
          expect(e.message).toBe(
            `Access denied: model '${model}' is blocked by policy${policyName ? ` '${policyName}'` : ""}`,
          );
          expect(e.name).toBe("ModelAccessDeniedError");
          expect(e).toBeInstanceOf(AgentError);
          expect(e.context.model).toBe(model);
          expect("policy_name" in e.context).toBe(Boolean(policyName));
          expect("subject" in e.context).toBe(Boolean(subject));
          expect("denial_message" in e.context).toBe(Boolean(denialMessage));
          expect(e.context.run_id).toBe("r");
          expect(isPolicyDenied(e)).toBe(true);
          expect(isPolicyDenied(new AgentError(model))).toBe(false);
          expect(e instanceof PolicyDeniedError).toBe(true);
          expect(new AgentError(model) instanceof PolicyDeniedError).toBe(false);
        },
      ),
    );
  });
});
