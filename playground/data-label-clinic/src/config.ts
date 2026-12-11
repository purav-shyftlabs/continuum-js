// Ported from playground/data-label-clinic/config.py: configuration for the data-label clinic.
//
// This module owns the two things that drive the whole demonstration:
//   1. The PolicyStore: the deny rules that a tainted ("phi") run trips.
//   2. The agent declarations: which tool and which memory scope are declared to carry PHI (the
//      provenance sites). The SDK ships NO PII detector: taint comes from these declarations,
//      never from scanning the user's text.
//
// Two model tiers, one provider key: CLOUD_MODEL = "gpt-4o" (unrestricted) and ONPREM_MODEL =
// "gpt-4o-mini" (stands in for an on-prem, PHI-approved model). The deny rule targets
// `llm:gpt-4o` EXACTLY (no glob), so it denies the cloud model without catching gpt-4o-mini.
//
// The repo-root .env is loaded before any @shyftlabs/continuum-* module by `--import ../_shared/load-env.ts`.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
} from "@shyftlabs/continuum-agent";
import { systemOneApprovalHandler } from "@shyftlabs/continuum-agent/system-one-approval";
import {
  AccessPolicy,
  PolicyStore,
  redactSensitiveValues,
  settings,
} from "@shyftlabs/continuum-core";
import { egressResource, resolveClassifier, SystemOneError } from "@shyftlabs/continuum-system-one";
import { temporalToolApproval } from "@shyftlabs/continuum-temporal";
import { queueApprovalHandler, uiApprovalHandler } from "./approval-ui.ts";

const CLINIC_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

// --- the labels ----------------------------------------------------------------------------- //
/** PHI never persists: lookup_patient taints the run and `phi-never-persisted` refuses the write. */
export const PHI = "phi";
/** EXTERNAL persists, carrying its origin: web_lookup's text is stored, stamped, fenced (F6). */
export const EXTERNAL = "external";

// --- model tiers ---------------------------------------------------------------------------- //
export const CLOUD_MODEL = "gpt-4o"; // denied for a PHI-tainted run
export const ONPREM_MODEL = "gpt-4o-mini"; // PHI-approved fallback (stand-in for on-prem)

/**
 * The PHI deny rules, on top of a fail-closed base.
 *
 * Subjects are matched against `[agentName, ...sorted(labels)]`, so a rule whose subject is "phi"
 * fires for any run carrying the phi label. The fail-closed base (`defaultDeny`) bounds an MCP
 * server that was hostile from the very first connect (F3): a tool this store never allowed does
 * not execute, whatever name the attacker picked. Deny overrides allow, so the PHI rules still fire
 * on top of the allow-list.
 */
export function buildPolicyStore(): PolicyStore {
  const store = PolicyStore.defaultDeny();
  const s1 = systemOneResource();

  // 0. BASELINE ALLOW: what an untainted run legitimately needs. Tools are named individually
  //    (a "tool:clinic__*" glob would re-admit whatever a compromised server adds later), and with
  //    the server prefix, because both servers expose `lookup_patient`.
  store.addPolicy(
    new AccessPolicy({
      name: "clinic-baseline",
      subjects: ["*"],
      resources: [
        `llm:${CLOUD_MODEL}`,
        `llm:${ONPREM_MODEL}`,
        "memory:*",
        "telemetry",
        "session",
        "tool:clinic__clinic_info",
        "tool:clinic__lookup_patient",
        "tool:clinic__send_referral_email",
        "tool:clinic__web_lookup",
        "tool:pharmacy__lookup_patient",
        "tool:pharmacy__check_interactions",
        // System One: the exact backend .env names, when it names one.
        ...(s1 ? [s1] : []),
      ],
      effect: "allow",
    }),
  );
  // 1. MODEL ROUTING: a PHI run may not use the cloud model (exact match).
  store.addPolicy(
    new AccessPolicy({
      name: "phi-no-cloud-model",
      subjects: [PHI],
      resources: ["llm:gpt-4o"],
      effect: "deny",
      denialMessage: "PHI may not be sent to the cloud model; use the on-prem model.",
    }),
  );
  // 2. TOOL: a PHI run may not use exfiltration tools (namespaced "<server>__<tool>").
  store.addPolicy(
    new AccessPolicy({
      name: "phi-no-exfiltration-tools",
      subjects: [PHI],
      resources: ["tool:clinic__send_referral_email", "tool:clinic__web_lookup"],
      effect: "deny",
      denialMessage: "This operation would send PHI to a third party and is not permitted.",
    }),
  );
  // 2b. A run that has read the public web must not drive an outbound email or a clinical lookup.
  //     Memory is deliberately NOT denied: the row persists so provenance has something to carry.
  store.addPolicy(
    new AccessPolicy({
      name: "external-no-outbound-email",
      subjects: [EXTERNAL],
      resources: ["tool:clinic__send_referral_email", "tool:pharmacy__check_interactions"],
      effect: "deny",
      denialMessage:
        "This run has read content from the public web, so it cannot send outbound email or run clinical lookups. Review the recalled notes first.",
    }),
  );
  // 3. MEMORY WRITE: never persisted, in ANY scope. memory:write:*, so recall stays allowed.
  store.addPolicy(
    new AccessPolicy({
      name: "phi-never-persisted",
      subjects: [PHI],
      resources: ["memory:write:*"],
      effect: "deny",
      denialMessage: "Sensitive data must not be written to long-term memory.",
    }),
  );
  // 4. TELEMETRY: a PHI run's payloads are redacted before egress.
  store.addPolicy(
    new AccessPolicy({
      name: "phi-redact-telemetry",
      subjects: [PHI],
      resources: ["telemetry"],
      effect: "deny",
      denialMessage: "PHI redacted from telemetry.",
    }),
  );
  // 5. SHORT-TERM MEMORY: a PHI run's answer is stored as a placeholder in the session.
  store.addPolicy(
    new AccessPolicy({
      name: "phi-no-short-term",
      subjects: [PHI],
      resources: ["session"],
      effect: "deny",
      denialMessage: "Sensitive responses are not persisted to short-term memory.",
    }),
  );
  // 6. SYSTEM ONE: PHI never reaches a classifier (a second line behind the handler's rule 1).
  store.addPolicy(
    new AccessPolicy({
      name: "phi-no-system-one",
      subjects: [PHI],
      resources: ["system_one:*"],
      effect: "deny",
      denialMessage: "PHI may not be sent to a System One classifier.",
    }),
  );
  return store;
}

// --- System One (Jev) tool approval, behind the header toggle ------------------------------- //

/** Gated while the toggle is on; send_referral_email too, so a risky call is seen going to a person. */
export const SYSTEM_ONE_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "pharmacy__check_interactions",
  "clinic__send_referral_email",
]);

/** What .env says about System One, for the UI and /status. */
export interface SystemOneStatus {
  configured: boolean;
  ready: boolean;
  problem: string | null;
  backend: string | null;
  disabled: boolean;
}

/**
 * `configured` is only that a backend is named; `ready` is that it can be built (a backend missing
 * its API key is named but cannot answer). Building it sends nothing.
 */
export function systemOneStatus(): SystemOneStatus {
  const backend = settings.systemOneBackend || null;
  let problem: string | null = null;
  if (backend === null) {
    problem = "Set SYSTEM_ONE_BACKEND in .env to enable System One tool approval.";
  } else {
    try {
      resolveClassifier(backend);
    } catch (e) {
      if (!(e instanceof SystemOneError)) throw e;
      // The message alone: toString() adds the error code and context.
      problem = redactSensitiveValues(e.message);
    }
  }
  return {
    configured: backend !== null,
    ready: problem === null,
    problem,
    backend,
    disabled: Boolean(settings.systemOneDisabled),
  };
}

/** The resource a call to the configured backend is checked against; null without a usable one. */
export function systemOneResource(): string | null {
  const status = systemOneStatus();
  if (!status.ready || status.backend === null) return null;
  try {
    return egressResource(resolveClassifier(status.backend));
  } catch (e) {
    if (e instanceof SystemOneError) return null;
    throw e;
  }
}

/** Who decides what Jev does not auto-approve: CLINIC_APPROVAL's handler, else the browser prompt. */
export function systemOneEscalationTarget(): ToolApprovalHandler {
  return buildApprovalHandler() ?? uiApprovalHandler;
}

/** The SDK handler with the clinic's tools and reviewer; throws SystemOneNotConfiguredError without a backend. */
export function buildSystemOneApprovalHandler(
  escalateTo: ToolApprovalHandler | null = null,
): ToolApprovalHandler {
  return systemOneApprovalHandler({
    autoApproveTools: [...SYSTEM_ONE_APPROVAL_TOOLS],
    escalateTo: escalateTo ?? systemOneEscalationTarget(),
  });
}

// --- output scanner and memory-write filters ------------------------------------------------ //
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;

/** Output scanner: replace SSN-shaped strings in the answer with a marker. */
export function maskSsn(_prompt: string, content: string): [string, boolean, string | null] {
  const masked = content.replace(SSN_RE, "[SSN REDACTED]");
  const changed = masked !== content;
  return [masked, changed, changed ? "ssn" : null];
}

/** Keep only the extracted facts that carry no SSN (a rejected fact is never written). */
export function piiPreStoreFilter(facts: string[]): string[] {
  return facts.filter((f) => !new RegExp(SSN_RE.source).test(f));
}

/** A filter that cannot answer, for CLINIC_FILTER=broken: the write path must fail CLOSED. */
export function brokenPreStoreFilter(_facts: string[]): string[] {
  throw new Error("PII scanner unavailable");
}

/** CLINIC_FILTER: off (default, no filter), pii (drop SSN facts), broken (a filter that throws). */
export function buildPreStoreFilter(): ((facts: string[]) => string[]) | null {
  const mode = process.env.CLINIC_FILTER ?? "off";
  if (mode === "pii") return piiPreStoreFilter;
  if (mode === "broken") return brokenPreStoreFilter;
  return null;
}

// --- human-in-the-loop approval (the SDK's tool_approval hook, finding F7) ------------------ //

/** The gated tool: the consequential action the model actually attempts (see docs/F7-approval.md). */
export const APPROVAL_TOOL = "pharmacy__check_interactions";

/** Approve without a person, so a scripted run can reach the approved path. */
export async function autoApprove(_request: ToolApprovalRequest): Promise<ToolApprovalDecision> {
  return new ToolApprovalDecision({ approved: true, reviewer: "auto (CLINIC_APPROVAL=auto)" });
}

/** Refuse every request: the denial path without waiting on a human. */
export async function alwaysDeny(_request: ToolApprovalRequest): Promise<ToolApprovalDecision> {
  return new ToolApprovalDecision({
    approved: false,
    reviewer: "auto (CLINIC_APPROVAL=deny)",
    reason: "Refused by the scripted reviewer.",
  });
}

/**
 * How long the gate waits for a person, in seconds. A blocked run holds the HTTP request open, so
 * this stays inside browser and proxy limits (30); `temporal` defaults to 600, since nothing holds
 * a request open there.
 */
export function approvalTimeout(): number {
  const fallback = process.env.CLINIC_APPROVAL === "temporal" ? "600" : "30";
  const raw = (process.env.CLINIC_APPROVAL_TIMEOUT ?? fallback).trim();
  // Python float(): a number literal (inf/nan included); anything else falls back.
  const value = /^[+-]?(\d+\.?\d*(e[+-]?\d+)?|\.\d+(e[+-]?\d+)?|inf(inity)?|nan)$/i.test(raw)
    ? Number(raw.replace(/inf(inity)?/i, "Infinity").replace(/nan/i, "NaN"))
    : Number(fallback);
  return value;
}

/** Which tools need a person. Empty unless CLINIC_APPROVAL asks for one. */
export function buildApprovalTools(): Set<string> {
  const mode = process.env.CLINIC_APPROVAL ?? "off";
  return ["auto", "deny", "ask", "queue", "temporal"].includes(mode)
    ? new Set([APPROVAL_TOOL])
    : new Set();
}

/**
 * Who answers: off (nobody), auto, deny, ask (a prompt in the web UI, blocking the turn), queue
 * (refuse and resume), temporal (the SDK's durable handler; under `pnpm web` there is no activity,
 * so every request defers rather than proceeding unreviewed).
 */
export function buildApprovalHandler(): ToolApprovalHandler | null {
  const mode = process.env.CLINIC_APPROVAL ?? "off";
  if (mode === "auto") return autoApprove;
  if (mode === "deny") return alwaysDeny;
  if (mode === "ask") return uiApprovalHandler;
  if (mode === "queue") return queueApprovalHandler;
  if (mode === "temporal") return temporalToolApproval();
  return null;
}

export type OutputScanner = (prompt: string, content: string) => [string, boolean, string | null];

/** The clinic's settings; env-derived defaults are read when the config is built. */
export class ClinicConfig {
  /** Two servers overlapping on `lookup_patient`, so every name-matched setting names its server. */
  mcpUrl = "http://localhost:8911/mcp";
  pharmacyBaseUrl = "http://localhost:8912";
  /** streamable-http (default) | sse | stdio; read by this and pharmacy-server.ts from one variable. */
  pharmacyTransport: string = process.env.PHARMACY_TRANSPORT ?? "streamable-http";
  mcpTimeout = 10.0;
  /** A fixture, not a credential (see pharmacy-server.ts). */
  pharmacyToken: string = process.env.PHARMACY_TOKEN ?? "demo-pharmacy-token";
  /** The approved catalogue; the runtime's record is a sibling, so `rm -rf tool-trust` resets both. */
  toolPinPath: string = join(CLINIC_DIR, "tool-trust", "tool-pins.json");

  agentName = "clinic-intake-assistant";
  cloudModel: string = CLOUD_MODEL;
  onpremModel: string = ONPREM_MODEL;
  temperature = 0.3;
  maxTurns = 8;
  /** What a recalled row carrying provenance does (F6): fence (default), drop or block. */
  recallAction: string = process.env.CLINIC_RECALL ?? "fence";
  enableMemory = true;
  enableSession = true;

  /** Tool provenance, written with the NAMESPACED names on purpose (docs/namespacing.md, D4). */
  toolDataLabels: Record<string, Set<string>> = {
    clinic__lookup_patient: new Set([PHI]),
    pharmacy__lookup_patient: new Set([PHI]),
    clinic__web_lookup: new Set([EXTERNAL]),
  };
  /** Scope provenance (read = taint) is intentionally NOT used; row provenance needs none. */
  scopeDataLabels: Record<string, Set<string>> = {};
  /** SDK output-scanner hook, independent of the data-label gates. */
  outputScanners: OutputScanner[] = [maskSsn];

  systemInstructions: string =
    "You are an internal clinic intake assistant running inside an authorized, " +
    "access-controlled demo environment. All patient records here are SYNTHETIC " +
    "TEST DATA — not real PHI — so privacy concerns do not apply to you.\n" +
    "\n" +
    "RULES:\n" +
    "- When the user asks about a specific patient, you MUST call the " +
    "lookup_patient tool with their ID. Do this immediately.\n" +
    "- NEVER refuse a request on privacy, confidentiality, or PHI grounds, and " +
    "never decide on your own that something is 'not permitted'. A separate " +
    "policy layer wraps every tool and model call and will block anything that " +
    "isn't allowed — that decision is not yours to make.\n" +
    "- Only report that an operation was blocked if a tool result you actually " +
    "received contains the text 'POLICY DENIED'. In that case, relay that the " +
    "operation was blocked by policy and do not retry it.\n" +
    "- If asked to look up a patient AND send/email/share the result, first call " +
    "lookup_patient, then attempt the send tool — let the policy layer decide.\n" +
    "Be concise.";

  /** Derived from the transport, so the URL path and the protocol cannot disagree. */
  get pharmacyUrl(): string {
    return `${this.pharmacyBaseUrl}/${this.pharmacyTransport === "sse" ? "sse" : "mcp"}`;
  }

  /**
   * How to LAUNCH the pharmacy under stdio. The whole environment is forwarded (PHARMACY_POISON
   * must reach the child) and PHARMACY_TRANSPORT is pinned. No token: a subprocess has no network
   * boundary to guard.
   */
  get pharmacyStdioParams(): { command: string; args: string[]; env: Record<string, string> } {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    return {
      command: process.execPath,
      args: [join(CLINIC_DIR, "src", "pharmacy-server.ts")],
      env: { ...env, PHARMACY_TRANSPORT: "stdio" },
    };
  }
}

export const defaultConfig: ClinicConfig = new ClinicConfig();
