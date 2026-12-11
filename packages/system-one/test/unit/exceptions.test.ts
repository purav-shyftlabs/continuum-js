// TS-only: spec 07 section 2 (exceptions.py row) and section 4 item 9. Python's multiple
// inheritance becomes a brand checked by `instanceof SystemOneError` plus the PolicyDenied brand.
import {
  ConfigurationError,
  isPolicyDenied,
  OrchestratorError,
  PolicyDeniedError,
  ProviderError,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  SystemOneAccessDeniedError,
  SystemOneBackendError,
  SystemOneCapabilityError,
  SystemOneDisabledError,
  SystemOneError,
  SystemOneNotConfiguredError,
  SystemOneResponseError,
  SystemOneTimeoutError,
} from "../../src/index.js";
import { useCleanSystemOneState } from "../helpers/clean-state.js";

useCleanSystemOneState();

const message = fc.option(fc.string({ minLength: 1, maxLength: 30 }), { nil: undefined });

// [class, name, error_code, default message, category]
const CASES = [
  [
    SystemOneError,
    "SystemOneError",
    "SYSTEM_ONE_ERROR",
    "System One classification failed",
    "internal",
  ],
  [
    SystemOneNotConfiguredError,
    "SystemOneNotConfiguredError",
    "SYSTEM_ONE_NOT_CONFIGURED",
    "No System One backend is configured",
    "configuration",
  ],
  [
    SystemOneDisabledError,
    "SystemOneDisabledError",
    "SYSTEM_ONE_DISABLED",
    "System One classification is disabled (SYSTEM_ONE_DISABLED)",
    "internal",
  ],
  [
    SystemOneCapabilityError,
    "SystemOneCapabilityError",
    "SYSTEM_ONE_CAPABILITY",
    "The System One backend cannot answer this question kind",
    "validation",
  ],
  [
    SystemOneResponseError,
    "SystemOneResponseError",
    "SYSTEM_ONE_INVALID_RESPONSE",
    "The System One backend returned an invalid answer",
    "provider",
  ],
  [
    SystemOneBackendError,
    "SystemOneBackendError",
    "SYSTEM_ONE_BACKEND_ERROR",
    "The System One backend failed",
    "provider",
  ],
  [
    SystemOneTimeoutError,
    "SystemOneTimeoutError",
    "SYSTEM_ONE_TIMEOUT",
    "The System One backend timed out",
    "timeout",
  ],
] as const;

describe("System One exceptions", () => {
  it.each(CASES)(
    "%o keeps the Python defaults and is a SystemOneError",
    (Cls, name, code, msg, category) => {
      fc.assert(
        fc.property(message, (m) => {
          const e = new Cls(m);
          expect(e).toBeInstanceOf(SystemOneError);
          expect(e).toBeInstanceOf(OrchestratorError);
          expect(e).toBeInstanceOf(Error);
          expect(e.name).toBe(name);
          expect(e.errorCode).toBe(code);
          expect(e.message).toBe(m || msg);
          expect(e.category).toBe(category);
          expect(e.severity).toBe("high");
          expect(isPolicyDenied(e)).toBe(false);
        }),
      );
    },
  );

  it("subclass instanceof checks stay exact", () => {
    for (const [A] of CASES) {
      for (const [B] of CASES) {
        const expected =
          A === B ||
          B === SystemOneError ||
          (A === SystemOneTimeoutError && B === SystemOneBackendError);
        expect(new A() instanceof B, `${A.name} instanceof ${B.name}`).toBe(expected);
      }
    }
    expect(new ConfigurationError() instanceof SystemOneError).toBe(false);
    expect(new ProviderError() instanceof SystemOneError).toBe(false);
  });

  it("NotConfigured is a ConfigurationError and puts config_key in context", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (key) => {
        const e = new SystemOneNotConfiguredError("x", { configKey: key });
        expect(e).toBeInstanceOf(ConfigurationError);
        expect(e.context).toEqual({ config_key: key });
      }),
    );
  });

  it("Backend and Timeout are ProviderErrors with provider, status and retryAfter", () => {
    const opt = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: null });
    fc.assert(
      fc.property(
        opt(fc.string({ minLength: 1 })),
        opt(fc.integer({ min: 100, max: 599 })),
        opt(fc.double({ noNaN: true })),
        fc.boolean(),
        (backend, status, retryAfter, timeout) => {
          const Cls = timeout ? SystemOneTimeoutError : SystemOneBackendError;
          const e = new Cls("failed", { backend, status, retryAfter });
          expect(e).toBeInstanceOf(ProviderError);
          expect(e.status).toBe(status);
          expect(e.retryAfter).toBe(retryAfter);
          const context: Record<string, unknown> = {};
          if (backend) context.provider = backend;
          if (status !== null) context.status = status;
          expect(e.context).toEqual(context);
        },
      ),
    );
  });

  it("AccessDenied carries the PolicyDenied brand, its message and context", () => {
    const opt = fc.option(fc.string({ maxLength: 12 }), { nil: null });
    fc.assert(
      fc.property(
        fc.string({ maxLength: 30 }),
        opt,
        fc.string({ maxLength: 20 }),
        (resource, policy, denial) => {
          const e = new SystemOneAccessDeniedError(resource, policy, denial);
          expect(e).toBeInstanceOf(PolicyDeniedError);
          expect(e).toBeInstanceOf(SystemOneError);
          expect(isPolicyDenied(e)).toBe(true);
          expect(e.errorCode).toBe("SYSTEM_ONE_ACCESS_DENIED");
          expect(e.message).toBe(
            `Access denied: '${resource}' is blocked by policy${policy ? ` '${policy}'` : ""}`,
          );
          const context: Record<string, unknown> = { resource };
          if (policy) context.policy_name = policy;
          if (denial) context.denial_message = denial;
          expect(e.context).toEqual(context);
        },
      ),
    );
  });
});
