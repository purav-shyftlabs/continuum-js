// security conformance: the cases in fixtures/security against @shyftlabs/continuum-core's security module.
import {
  AccessPolicy,
  ALLOW_INSECURE_ENV,
  configureEnv,
  enforceCredential,
  getLogger,
  InsecureConfigurationError,
  isWeakSecret,
  PolicyStore,
  printf,
} from "@shyftlabs/continuum-core";
import { vi } from "vitest";
import { defineArea } from "./cases.js";

interface PolicyInput {
  name: string;
  subjects: string[];
  resources: string[];
  effect: string;
  denial_message: string;
}

function build(i: {
  via: string;
  default_effect: string;
  policies: PolicyInput[];
  remove: string[];
}): PolicyStore {
  const policies = i.policies.map(
    (p) => new AccessPolicy({ ...p, denialMessage: p.denial_message }),
  );
  let store: PolicyStore;
  if (i.via === "default_deny") store = PolicyStore.defaultDeny(policies);
  else if (i.via === "init") store = new PolicyStore({ policies, defaultEffect: i.default_effect });
  else {
    store = new PolicyStore({ defaultEffect: i.default_effect });
    for (const p of policies) store.addPolicy(p);
  }
  for (const name of i.remove) store.removePolicy(name);
  return store;
}

defineArea("security", {
  "policy-check": (i) => {
    const store = build(i);
    return {
      policies: store.listPolicies().map((p) => p.name),
      decisions: (i.checks as [string | string[], string][]).map(([subject, resource]) => {
        const d = store.check(subject, resource);
        return {
          allowed: d.allowed,
          policy_name: d.policyName,
          reason: d.reason,
          denial_message: d.denialMessage,
        };
      }),
    };
  },
  "is-weak-secret": (i) => isWeakSecret(i.value, { minLength: i.min_length }),
  enforce: (i) => {
    const warnings: string[] = [];
    const spy = vi
      .spyOn(getLogger("continuum.security.secrets_guard"), "warning")
      .mockImplementation((msg, ...args) => {
        warnings.push(printf(String(msg), args));
      });
    configureEnv(i.allow === null ? {} : { [ALLOW_INSECURE_ENV]: i.allow });
    try {
      enforceCredential({
        service: i.service,
        credential: i.credential,
        envVar: i.env_var,
        minLength: i.min_length,
      });
    } catch (e) {
      if (!(e instanceof InsecureConfigurationError)) throw e;
      return { outcome: "raise", error: e.name, message: e.message, context: e.context };
    } finally {
      configureEnv(undefined);
      spy.mockRestore();
    }
    return warnings.length ? { outcome: "warn", warning: warnings[0] } : { outcome: "ok" };
  },
});
