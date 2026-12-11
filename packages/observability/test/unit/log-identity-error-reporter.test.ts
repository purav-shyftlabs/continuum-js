// Ported from tests/unit/test_log_identity.py @ continuum 2.1.0 (fa2f7de)
//
// TestErrorReporterDoesNotShipIdentity only (the rest is ported in packages/core). An error raised
// outside a traced run makes a NEW trace stamped with the log context's user and session: they
// must be pseudonymised exactly as the log renders them. Ids and secrets are generated.
import { _contextForOutput, LogContext } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ErrorReporter } from "../../src/error-reporter.js";

const secret = fc.stringMatching(/^[0-9a-f]{32,64}$/);
const id = fc
  .tuple(fc.stringMatching(/^[a-z]{3,10}$/), fc.stringMatching(/^[a-z0-9-]{1,10}$/))
  .map(([user, conv]) => `c:${conv}:u:${user}@clinic.example`);

const keyed = (s: string) => overrideSettings({ logPromptContent: false, sessionIdSecret: s });

function _report(user: string, session: string): Record<string, unknown> {
  const manager = {
    isEnabled: true,
    trace: vi.fn((_name: string, _opts: Record<string, unknown>) => null),
    event: vi.fn(),
    flush: vi.fn(),
  };
  const reporter = new ErrorReporter();
  new LogContext({ userId: user, sessionId: session }).run(() =>
    reporter._reportViaProviderManager(manager, reporter._buildErrorData(new Error("boom"))),
  );
  expect(manager.event).not.toHaveBeenCalled();
  return manager.trace.mock.calls[0]?.[1] as Record<string, unknown>;
}

describe("TestErrorReporterDoesNotShipIdentity", () => {
  it("test_the_user_id_is_pseudonymised", () => {
    fc.assert(
      fc.property(secret, id, id, (s, user, session) => {
        keyed(s);
        const kwargs = _report(user, session);
        expect(kwargs.user_id).toMatch(/^id#[0-9a-f]{16}$/);
        expect(String(kwargs.user_id)).not.toContain(user);
      }),
    );
  });

  it("test_the_session_id_is_pseudonymised", () => {
    fc.assert(
      fc.property(secret, id, id, (s, user, session) => {
        keyed(s);
        const kwargs = _report(user, session);
        expect(String(kwargs.session_id)).not.toContain(session);
        expect(kwargs.session_id).toMatch(/^id#/);
      }),
    );
  });

  it("test_it_matches_the_log_rendering", () => {
    fc.assert(
      fc.property(secret, id, id, (s, user, session) => {
        keyed(s);
        const inLog = new LogContext({ userId: user, sessionId: session }).run(_contextForOutput);
        const kwargs = _report(user, session);
        expect(kwargs.session_id).toBe(inLog.session_id);
        expect(kwargs.user_id).toBe(inLog.user_id);
      }),
    );
  });
});
