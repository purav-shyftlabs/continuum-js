// Ported from playground/gateway-local-shop/test_agent_logging.py @ continuum 2.1.0 (fa2f7de)
// The demo's own session line must not print the session id, and the session-failure lines must
// not print the user id. No servers and no model: chat() is driven over stubs.
import { InsecureConfigurationError, logId } from "@shyftlabs/continuum-core";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalShopAgent } from "../src/agent.ts";
import { shopConfig } from "../src/config.ts";

// Generated canary users: distinctive, valid for validateUserId, never a substring of a pseudonym.
const user = fc.stringMatching(/^ZZQX-CANARY-[a-f0-9]{4,12}$/);
const runs = { numRuns: 10 } as const;

let logs: ReturnType<typeof captureLogs>;
beforeEach(() => {
  overrideSettings({ logPromptContent: false, sessionIdSecret: "0123456789abcdef".repeat(4) });
});

/** A LocalShopAgent over stubs, whose session setup returns or raises. */
function shop({ sessionId = null as string | null, error = null as Error | null } = {}) {
  const s = Object.create(LocalShopAgent.prototype) as LocalShopAgent;
  Object.assign(s, {
    config: shopConfig(),
    _initialized: true,
    _mcpServer: null,
    _toolExecutor: null,
    _agent: {},
    _container: {
      sessionClient: {
        isEnabled: true,
        getOrCreateSession: vi.fn(async () => {
          if (error) throw error;
          return sessionId;
        }),
      },
    },
    _runner: {
      _sessionService: {
        loadToolContextState: vi.fn(async () => ({ set: vi.fn() })),
        saveToolContextState: vi.fn(async () => {}),
      },
      run: vi.fn(async () => ({ content: "ok" })),
      runStream: async function* () {},
    },
  });
  return s;
}

/** Run chat() or drain chatStream(), whichever is under test. */
async function drive(s: LocalShopAgent, method: string, userId: string): Promise<void> {
  if (method === "chat") {
    await s.chat("hello", userId, "conv-1");
    return;
  }
  for await (const _ of s.chatStream("hello", userId, "conv-1")) {
    // drain
  }
}

function line(marker: string): string {
  const found = logs.text().filter((l) => l.includes(marker));
  expect(found, `the line was not emitted: ${logs.text()}`).not.toHaveLength(0);
  return found[0] as string;
}

const runChat = async (sessionId: string, userId: string): Promise<string> => {
  logs = captureLogs();
  await shop({ sessionId }).chat("hello", userId, "conv-1");
  return line("Active Session ID");
};

describe("TestActiveSessionLine", () => {
  it("test_a_plaintext_session_id_does_not_reach_the_log", async () => {
    // The shipped default: the plaintext session id contains the user's id verbatim.
    await fc.assert(
      fc.asyncProperty(user, async (u) => {
        expect(await runChat(`c:conv-1:u:${u}`, u)).not.toContain(u);
      }),
      runs,
    );
  });

  it("test_it_matches_the_sdk_s_rendering_of_the_same_session", async () => {
    await fc.assert(
      fc.asyncProperty(user, async (u) => {
        const sid = `c:conv-1:u:${u}`;
        expect(await runChat(sid, u)).toContain(String(logId(sid)));
      }),
      runs,
    );
  });

  it("test_a_hashed_session_id_is_pseudonymised_too", async () => {
    await fc.assert(
      fc.asyncProperty(user, fc.stringMatching(/^s_[0-9a-f]{32}$/), async (u, hashed) => {
        const text = await runChat(hashed, u);
        expect(text).not.toContain(hashed);
        expect(text).toContain(String(logId(hashed)));
      }),
      runs,
    );
  });
});

const CASES: [string, string][] = [
  ["chat", "insecure"],
  ["chat", "failure"],
  ["chat_stream", "insecure"],
  ["chat_stream", "failure"],
];

const errorFor = (kind: string): Error =>
  kind === "insecure"
    ? new InsecureConfigurationError("SESSION_ID_SECRET is too short")
    : new Error("redis unreachable");

async function failureLine(method: string, kind: string, u: string, error = errorFor(kind)) {
  logs = captureLogs();
  await drive(shop({ error }), method === "chat" ? "chat" : "stream", u);
  return line(kind === "insecure" ? "Insecure session config" : "Session init failed");
}

describe("TestSessionFailureLines", () => {
  for (const [method, kind] of CASES) {
    it(`test_the_user_id_does_not_reach_the_log[${method}-${kind}]`, async () => {
      await fc.assert(
        fc.asyncProperty(user, async (u) => {
          expect(await failureLine(method, kind, u)).not.toContain(u);
        }),
        runs,
      );
    });

    it(`test_it_names_the_user_as_every_sdk_line_does[${method}-${kind}]`, async () => {
      await fc.assert(
        fc.asyncProperty(user, async (u) => {
          expect(await failureLine(method, kind, u)).toContain(String(logId(u)));
        }),
        runs,
      );
    });

    it(`test_the_reason_survives[${method}-${kind}]`, async () => {
      // The exception is the diagnostic. It must still be on the line.
      await fc.assert(
        fc.asyncProperty(user, async (u) => {
          const error = errorFor(kind);
          expect(await failureLine(method, kind, u, error)).toContain(error.message);
        }),
        runs,
      );
    });
  }
});
