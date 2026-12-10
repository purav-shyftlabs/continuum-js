// Port of continuum/security: access policy engine, ambient active policy, credential guard.
export {
  AccessPolicy,
  type AccessPolicyInit,
  PolicyDecision,
  type PolicyDecisionInit,
  PolicyStore,
  type PolicyStoreOptions,
} from "./policy.js";
export {
  ActivePolicy,
  getActivePolicy,
  type PolicyRunContext,
  resetActivePolicy,
  resolveActivePolicy,
  setActivePolicy,
  useActivePolicy,
} from "./policy-context.js";
export {
  ALLOW_INSECURE_ENV,
  type EnforceCredentialOptions,
  enforceCredential,
  isWeakSecret,
  MIN_OFFLINE_SECRET_LENGTH,
  WEAK_SECRETS,
} from "./secrets-guard.js";
