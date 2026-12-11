// Ported from tests/unit/test_session_ownership.py @ continuum 2.1.0 (fa2f7de)
//
// A session id is a name, not an authorization: the principal (bound in async context) and the pure
// ownership decision. Principals and owners are generated. The SessionClient gate classes
// (TestSessionClientGate, TestFailClosedWhenDegraded, TestLLMClientDoor, TestFixesCompose,
// TestPermissiveDefaultLeavesTheOmissionPathOpen, TestSecureByDefaultBehaviour) port with 05-WP7.
import { setTimeout as sleep } from "node:timers/promises";
import { _userIdVar, SETTINGS_FIELDS } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bindPrincipal, evaluateOwnership, getPrincipal, SessionConfig } from "../../src/index.js";

const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/);
const pair = fc.tuple(name, name).filter(([a, b]) => a !== b);
const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 100 });
};

describe("TestPrincipal", () => {
  it("test_unbound_by_default", () => {
    expect(getPrincipal()).toBeNull();
  });

  it("test_bind_and_restore", () => {
    run(
      fc.property(name, (p) => {
        bindPrincipal(p, () => expect(getPrincipal()).toBe(p));
        expect(getPrincipal()).toBeNull();
      }),
    );
  });

  it("test_nesting_restores_the_outer_value", () => {
    run(
      fc.property(pair, ([outer, inner]) => {
        bindPrincipal(outer, () => {
          bindPrincipal(inner, () => expect(getPrincipal()).toBe(inner));
          expect(getPrincipal()).toBe(outer);
        });
      }),
    );
  });

  it("test_restored_even_when_the_body_raises", () => {
    run(
      fc.property(name, (p) => {
        expect(() =>
          bindPrincipal(p, () => {
            throw new Error("boom");
          }),
        ).toThrow("boom");
        expect(getPrincipal()).toBeNull();
      }),
    );
  });

  it("test_concurrent_tasks_do_not_leak_into_each_other", async () => {
    const names = fc.sample(fc.uniqueArray(name, { minLength: 2, maxLength: 8 }), 1)[0] as string[];
    const seen: Record<string, string | null> = {};
    await Promise.all(
      names.map((n, i) =>
        bindPrincipal(n, async () => {
          await sleep(((names.length - i) * 3) % 17);
          seen[n] = getPrincipal();
        }),
      ),
    );
    expect(seen).toEqual(Object.fromEntries(names.map((n) => [n, n])));
  });

  it("test_the_telemetry_user_id_is_not_a_principal", () => {
    run(
      fc.property(name, (victim) => {
        const token = _userIdVar.set(victim);
        try {
          expect(getPrincipal()).toBeNull();
        } finally {
          _userIdVar.reset(token);
        }
      }),
    );
  });
});

describe("TestOwnershipDecision", () => {
  it("test_owner_matches_the_principal", () => {
    run(
      fc.property(name, (u) => {
        expect(evaluateOwnership({ storedUserId: u, principal: u }).allowed).toBe(true);
      }),
    );
  });

  it("test_owner_differs_from_the_principal", () => {
    run(
      fc.property(pair, ([owner, other]) => {
        const check = evaluateOwnership({ storedUserId: owner, principal: other, mode: "enforce" });
        expect(check.allowed).toBe(false);
        expect(check.problem).toBeTruthy();
      }),
    );
  });

  it("test_a_session_with_no_owner_is_open", () => {
    const check = evaluateOwnership({ storedUserId: null, principal: null, mode: "enforce" });
    expect(check.allowed).toBe(true);
    expect(check.problem).toBeNull();
  });

  it("test_an_unowned_session_is_open_even_to_a_bound_principal", () => {
    run(
      fc.property(name, (p) => {
        expect(
          evaluateOwnership({ storedUserId: null, principal: p, mode: "enforce" }).allowed,
        ).toBe(true);
      }),
    );
  });

  it("test_no_principal_is_capability_access_not_a_refusal", () => {
    run(
      fc.property(name, (owner) => {
        const check = evaluateOwnership({ storedUserId: owner, principal: null, mode: "enforce" });
        expect(check.allowed).toBe(true);
        expect(check.problem).toBeNull();
      }),
    );
  });

  it("test_require_principal_closes_that_door", () => {
    run(
      fc.property(name, (owner) => {
        const check = evaluateOwnership({
          storedUserId: owner,
          principal: null,
          mode: "enforce",
          requirePrincipal: true,
        });
        expect(check.allowed).toBe(false);
      }),
    );
  });

  it.each(["open", "audit"] as const)("test_non_enforcing_modes_allow_but_report[%s]", (mode) => {
    run(
      fc.property(pair, ([owner, other]) => {
        const check = evaluateOwnership({ storedUserId: owner, principal: other, mode });
        expect(check.allowed).toBe(true);
        expect(check.problem).toBeTruthy();
      }),
    );
  });

  it("test_enforce_refuses_the_same_case", () => {
    run(
      fc.property(pair, ([owner, other]) => {
        expect(
          evaluateOwnership({ storedUserId: owner, principal: other, mode: "enforce" }).allowed,
        ).toBe(false);
      }),
    );
  });

  it("test_unverifiable_ownership_fails_closed_under_enforce", () => {
    run(
      fc.property(name, (p) => {
        const check = evaluateOwnership({
          storedUserId: null,
          principal: p,
          mode: "enforce",
          unverifiable: true,
        });
        expect(check.allowed).toBe(false);
      }),
    );
  });

  it("test_unverifiable_ownership_is_tolerated_below_enforce", () => {
    run(
      fc.property(name, (p) => {
        const check = evaluateOwnership({
          storedUserId: null,
          principal: p,
          mode: "audit",
          unverifiable: true,
        });
        expect(check.allowed).toBe(true);
        expect(check.problem).toBeTruthy();
      }),
    );
  });
});

describe("TestSecureByDefault", () => {
  it("test_ownership_is_enforced_by_default", () => {
    expect(new SessionConfig().session_ownership).toBe("enforce");
  });

  it("test_a_principal_is_not_required_by_default", () => {
    expect(SETTINGS_FIELDS.session_require_principal[1]).toBe(false);
  });

  it("test_the_underlying_settings_agree", () => {
    expect(SETTINGS_FIELDS.session_ownership[1]).toBe("enforce");
    expect(SETTINGS_FIELDS.session_require_principal[1]).toBe(false);
  });

  it("test_a_deployment_can_still_opt_down", () => {
    const cfg = new SessionConfig({ session_ownership: "open", require_principal: false });
    expect(cfg.session_ownership).toBe("open");
    expect(cfg.require_principal).toBe(false);
  });
});
