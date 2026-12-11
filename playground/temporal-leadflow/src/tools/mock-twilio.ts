// Port of tools/mock_twilio.py: FakeTwilioMCP, an in-process mock of a Twilio voice MCP server.
//
// Provides three tools:
//   call_lead          -- simulate placing a call; returns a brief transcript
//   leave_voicemail    -- simulate leaving a voicemail; returns confirmation
//   check_availability -- look up a lead's preferred contact window from mock CRM
//
// Real Twilio: replace this server with a real MCP server URL in temporal/worker.ts.
import { createHash } from "node:crypto";
import { pyJsonDumps, pyStr } from "@shyftlabs/continuum-core";
import {
  type CallToolResult,
  type GetPromptResult,
  type ListPromptsResult,
  MCPServer,
  type MCPTool,
  type Resource,
} from "@shyftlabs/continuum-tools";

const TOOLS: MCPTool[] = [
  {
    name: "call_lead",
    description: "Place a simulated outbound call to a lead. Returns a call transcript.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Lead business name" },
        phone: { type: "string", description: "Phone number to call" },
        goal: { type: "string", description: "Goal of the call (e.g. book a meeting)" },
      },
      required: ["name", "phone", "goal"],
    },
  },
  {
    name: "leave_voicemail",
    description: "Leave a voicemail for a lead who did not answer.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Lead business name" },
        phone: { type: "string", description: "Phone number" },
        message: { type: "string", description: "Voicemail message script" },
      },
      required: ["name", "phone", "message"],
    },
  },
  {
    name: "check_availability",
    description:
      "Query the CRM for a lead's preferred contact window or previous interaction notes.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Lead business name" } },
      required: ["name"],
    },
  },
];

// Outcome rotation, keyed by lead name via stableIndex.
const OUTCOMES = [
  "meeting_booked",
  "no_answer",
  "not_interested",
  "callback_requested",
  "voicemail",
];
const CRM_WINDOWS: [string, string][] = [
  ["weekday mornings 9am–11am", "Prefers early calls. Owner is very responsive."],
  ["Tuesday/Thursday afternoons 2pm–4pm", "Spoke briefly last quarter, showed mild interest."],
  ["Friday mornings only", "Very busy — keep calls under 3 minutes."],
  ["any weekday", "New lead. No prior contact. Decision maker is the manager."],
  ["Monday mornings 8am–10am", "Previously requested a callback but never followed up."],
];

/**
 * A per-name index that survives a restart: sha256 of the UTF-8 name as a big integer, modulo
 * `modulo` (the Python version replaced a per-process salted `hash()`, which made the turn budget
 * a campaign needs change run to run).
 */
export function stableIndex(name: string, modulo: number): number {
  const hex = createHash("sha256").update(name, "utf8").digest("hex");
  return Number(BigInt(`0x${hex}`) % BigInt(modulo));
}

const text = (t: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: t }],
  isError,
});

/** In-process mock of a Twilio voice MCP server. */
export class FakeTwilioMCP extends MCPServer {
  private connected = false;

  get name(): string {
    return "twilio-mcp";
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async cleanup(): Promise<void> {
    this.connected = false;
  }

  async listTools(): Promise<MCPTool[]> {
    if (!this.connected) throw new Error("FakeTwilioMCP not connected");
    return TOOLS;
  }

  async callTool(toolName: string, args: Record<string, unknown> | null): Promise<CallToolResult> {
    if (!this.connected) throw new Error("FakeTwilioMCP not connected");
    const a = args ?? {};
    // Python `args.get(key, default)` inside an f-string.
    const arg = (key: string, fallback: string): string => (key in a ? pyStr(a[key]) : fallback);

    if (toolName === "call_lead") {
      const name = arg("name", "the business");
      const phone = arg("phone", "unknown");
      const goal = arg("goal", "discuss services");
      const outcome = OUTCOMES[stableIndex(name, OUTCOMES.length)];
      const head = `[CALL LOG] Calling ${name} at ${phone}\n`;
      if (outcome === "meeting_booked") {
        return text(
          `${head}Ring... Ring...\n` +
            `Owner: Hello, ${name}.\n` +
            `Agent: Hi! I'm reaching out to ${goal}. Do you have 15 minutes this week for a quick demo?\n` +
            "Owner: Sure, how about Thursday at 2pm?\n" +
            "Agent: Perfect! I'll send a calendar invite right now.\n" +
            "[OUTCOME: MEETING BOOKED — Thursday 2pm]",
        );
      }
      if (outcome === "no_answer") {
        return text(
          `${head}Ring... Ring... Ring... Ring...\n` +
            "[OUTCOME: NO ANSWER — went to voicemail system]",
        );
      }
      if (outcome === "not_interested") {
        return text(
          `${head}Ring...\n` +
            "Owner: Hello?\n" +
            `Agent: Hi! I'm reaching out to ${goal}.\n` +
            "Owner: We're not interested in any sales calls, please remove us from your list.\n" +
            "Agent: Absolutely, sorry to bother you. Have a great day!\n" +
            "[OUTCOME: NOT INTERESTED — do not contact]",
        );
      }
      if (outcome === "callback_requested") {
        return text(
          `${head}Ring... Ring...\n` +
            `Receptionist: ${name}, how can I help?\n` +
            `Agent: Hi! I'm reaching out to ${goal}. Is the owner available?\n` +
            "Receptionist: They're in a meeting right now. Can I take a message?\n" +
            "Agent: Sure — could they call back at their convenience?\n" +
            "Receptionist: I'll pass that along. Try again Friday morning.\n" +
            "[OUTCOME: CALLBACK REQUESTED — try Friday morning]",
        );
      }
      return text(
        `${head}Ring... Ring... Ring...\n` +
          `Voicemail: You've reached ${name}. Please leave a message.\n` +
          "Agent: Hi, this is a message for the owner. I'd love to show you how our AI platform " +
          `can help with ${goal}. I'll try again or feel free to reach back.\n` +
          "[OUTCOME: VOICEMAIL LEFT]",
      );
    }

    if (toolName === "leave_voicemail") {
      const name = arg("name", "the business");
      const message = arg("message", "Please call us back.");
      return text(
        `[VOICEMAIL LOG] No answer at ${name}.\n` +
          `Voicemail left: "${message}"\n` +
          "[OUTCOME: VOICEMAIL]",
      );
    }

    if (toolName === "check_availability") {
      const name = arg("name", "unknown");
      const [window, notes] = CRM_WINDOWS[stableIndex(name, CRM_WINDOWS.length)] as [
        string,
        string,
      ];
      return text(
        pyJsonDumps({
          lead: name,
          last_contact: notes.includes("New lead") ? "never" : "3 months ago",
          preferred_window: window,
          notes,
        }),
      );
    }

    return text(`Unknown tool: ${toolName}`, true);
  }

  async listPrompts(): Promise<ListPromptsResult> {
    return { prompts: [] };
  }

  async getPrompt(): Promise<GetPromptResult> {
    return { messages: [] };
  }

  // The Python mock has no resource methods; the TS base class requires them.
  async listResources(): Promise<Resource[]> {
    return [];
  }

  async readResource(uri: string): Promise<string> {
    throw new Error(`FakeTwilioMCP has no resource ${uri}`);
  }
}
