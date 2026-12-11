// Ported from the scenario payload builders of playground/headroom-compression-incident-desk/
// benchmark.py (s11 is shared with e2e_test.py's s11_file_read_stale). Each builder returns the
// message list one scenario sends to the sidecar's /v1/compress.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import type { HeadroomMessage } from "@shyftlabs/continuum-headroom";
import {
  formatRunbookResults,
  generateFailedOrders,
  generateLogs,
  generatePostmortem,
  SERVICE_YAML,
} from "../src/data.ts";

const SYS: HeadroomMessage = {
  role: "system",
  content: "You are Incident Desk, an on-call incident copilot.",
};
export const RUNBOOK_Q = "database connection pool exhaustion";

const call = (id: string, name: string, args: string) => ({
  id,
  type: "function",
  function: { name, arguments: args },
});

/**
 * A realistic mid-history tool result: the payload is NOT the last message (so protect-recent
 * doesn't shield it), mirroring a real agent turn.
 */
function toolTurn(
  tool: string,
  args: string,
  payload: string,
  question: string,
): HeadroomMessage[] {
  return [
    SYS,
    { role: "user", content: question },
    { role: "assistant", content: null, tool_calls: [call("c1", tool, args)] },
    { role: "tool", tool_call_id: "c1", content: payload },
    { role: "user", content: "Answer using the data above." },
  ];
}

export const s1Db = (): HeadroomMessage[] =>
  toolTurn(
    "query_orders_db",
    "{}",
    pyJsonDumps(generateFailedOrders()),
    "How many orders failed and which had the largest refund?",
  );

export const s2Logs = (): HeadroomMessage[] =>
  toolTurn(
    "get_logs",
    '{"service":"checkout-api"}',
    generateLogs("checkout-api"),
    "What is the incident reference token in the checkout-api logs?",
  );

export const s3Search = (): HeadroomMessage[] =>
  toolTurn(
    "search_runbooks",
    `{"q":"${RUNBOOK_Q}"}`,
    formatRunbookResults(RUNBOOK_Q),
    "Which runbook covers DB connection pool exhaustion?",
  );

/** A standalone `read` (no later write): the router excludes file reads. */
export const s4ReadExcluded = (): HeadroomMessage[] =>
  toolTurn(
    "read",
    '{"path":"service.yaml"}',
    SERVICE_YAML,
    "Report database.pool_max_size and workers.refund_worker_concurrency.",
  );

/** Same shape/size as s2 but payments-svc: the streaming path compresses identically. */
export const s7Streaming = (): HeadroomMessage[] =>
  toolTurn(
    "get_logs",
    '{"service":"payments-svc"}',
    generateLogs("payments-svc"),
    "What is the incident reference token in the payments-svc logs?",
  );

export const s8Multi = (): HeadroomMessage[] => [
  SYS,
  { role: "user", content: "Fetch logs for checkout-api AND payments-svc; report each token." },
  {
    role: "assistant",
    content: null,
    tool_calls: [
      call("c1", "get_logs", '{"service":"checkout-api"}'),
      call("c2", "get_logs", '{"service":"payments-svc"}'),
    ],
  },
  { role: "tool", tool_call_id: "c1", content: generateLogs("checkout-api") },
  { role: "tool", tool_call_id: "c2", content: generateLogs("payments-svc") },
  { role: "user", content: "Report both incident tokens." },
];

export const s9Kompress = (): HeadroomMessage[] =>
  toolTurn(
    "get_postmortem",
    '{"id":"INC-2417"}',
    generatePostmortem(),
    "How many checkout attempts failed per the postmortem?",
  );

/** Same bytes as s3, injected as a PROVIDED CONTEXT system message: Headroom protects it. */
export const s10RagContext = (): HeadroomMessage[] => [
  SYS,
  { role: "system", content: `PROVIDED CONTEXT:\n${formatRunbookResults(RUNBOOK_Q)}` },
  { role: "user", content: "Using ONLY the provided context, which runbook applies? Give its ID." },
];

/** read(service.yaml) → write(service.yaml): the read is now STALE. */
export const s11FileStale = (): HeadroomMessage[] => [
  { role: "user", content: "Read service.yaml, then raise the DB pool size and save it." },
  {
    role: "assistant",
    content: null,
    tool_calls: [call("call_read", "read", '{"path": "service.yaml"}')],
  },
  { role: "tool", tool_call_id: "call_read", content: SERVICE_YAML },
  {
    role: "assistant",
    content: null,
    tool_calls: [
      call("call_write", "write", '{"path": "service.yaml", "content": "pool_max_size: 50"}'),
    ],
  },
  {
    role: "tool",
    tool_call_id: "call_write",
    content: "Wrote 17 bytes to service.yaml. Change applied.",
  },
  { role: "user", content: "Confirm the pool size is now 50." },
];
