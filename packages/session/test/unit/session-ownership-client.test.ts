// Ported from tests/unit/test_session_ownership.py @ continuum 2.1.0 (fa2f7de)
//
// The SessionClient half of the ownership tests: the client gates every data-bearing operation
// against the bound principal (the principal and decision halves are in session-ownership.test.ts).
// Owners and strangers are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  bindPrincipal,
  type SessionClient,
  type SessionConfigInit,
  SessionNotFoundError,
  SessionOwnershipError,
} from "../../src/index.js";
import { memoryClient, SECRET } from "./client-helpers.js";

const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const ownerAndStranger = fc.tuple(name, name).filter(([a, b]) => a !== b);
const runs = { numRuns: 15 };
const hi = { role: "user", content: "hi" } as const;
const noMem = { storeInMemory: false };

const client = (mode: "open" | "audit" | "enforce" = "enforce", init: SessionConfigInit = {}) =>
  memoryClient({ session_ownership: mode, ...init });

const seed = (c: SessionClient, owner = "alice"): Promise<string> =>
  bindPrincipal(owner, () => c.getOrCreateSession(null, owner, "conv-1"));

// A stranger's call is refused for every generated owner/stranger pair.
async function strangerRefused(op: (c: SessionClient, sid: string) => Promise<unknown>) {
  await fc.assert(
    fc.asyncProperty(ownerAndStranger, async ([owner, stranger]) => {
      const c = client();
      const sid = await seed(c, owner);
      await expect(bindPrincipal(stranger, () => op(c, sid))).rejects.toThrow(
        SessionOwnershipError,
      );
    }),
    runs,
  );
}

describe("TestSessionClientGate", () => {
  it("test_owner_can_read_their_history", async () => {
    await fc.assert(
      fc.asyncProperty(name, async (owner) => {
        const c = client();
        const sid = await seed(c, owner);
        await bindPrincipal(owner, async () => {
          await c.addMessage(sid, hi, noMem);
          expect(await c.getConversationHistory(sid)).toHaveLength(1);
        });
      }),
      runs,
    );
  });

  it("test_a_stranger_cannot_read_history", () =>
    strangerRefused((c, sid) => c.getConversationHistory(sid)));

  it("test_a_stranger_cannot_write_into_the_session", () =>
    strangerRefused((c, sid) => c.addMessage(sid, hi, noMem)));

  it("test_a_stranger_cannot_read_metadata", () =>
    strangerRefused((c, sid) => c.getSessionMetadata(sid)));

  it("test_a_stranger_cannot_clear_the_session", () =>
    strangerRefused((c, sid) => c.clearSession(sid)));

  it("test_a_stranger_cannot_delete_the_session", () =>
    strangerRefused((c, sid) => c.deleteSession(sid)));

  it("test_the_error_names_the_session_but_not_the_owner", async () => {
    await fc.assert(
      // Owners long enough that a chance substring of the hex digest is not mistaken for a leak.
      fc.asyncProperty(fc.stringMatching(/^own-[a-z]{12}$/), name, async (owner, stranger) => {
        const c = client("enforce", { hash_session_ids: true, session_id_secret: SECRET });
        const sid = await seed(c, owner);
        const err = await bindPrincipal(stranger, () => c.getConversationHistory(sid)).catch(
          (e) => e,
        );
        expect(err).toBeInstanceOf(SessionOwnershipError);
        expect(err.message).not.toContain(owner);
        expect(err.sessionId).toBe(sid);
      }),
      runs,
    );
  });

  it("test_a_plaintext_id_discloses_its_owner_by_construction", async () => {
    const c = client("enforce", { hash_session_ids: false });
    const sid = await seed(c, "alice");
    expect(sid).toContain("alice");
    const err = await bindPrincipal("mallory", () => c.getConversationHistory(sid)).catch((e) => e);
    expect(err).toBeInstanceOf(SessionOwnershipError);
    const count = (s: string) => s.split("alice").length - 1;
    expect(count(err.message)).toBe(count(sid));
  });

  it("test_unowned_sessions_stay_reachable", async () => {
    const c = client();
    const sid = await c.getOrCreateSession();
    await c.addMessage(sid, hi, noMem);
    expect(await c.getConversationHistory(sid)).toHaveLength(1);
  });

  it("test_capability_access_is_available_but_must_be_asked_for", async () => {
    const c = client("enforce", { require_principal: false });
    const sid = await seed(c);
    expect(await c.getConversationHistory(sid)).toEqual([]);
  });

  it("test_require_principal_closes_that_path", async () => {
    const c = client("enforce", { require_principal: true });
    const sid = await seed(c);
    await expect(c.getConversationHistory(sid)).rejects.toThrow(SessionOwnershipError);
  });

  it.each(["open", "audit"] as const)("test_non_enforcing_modes_do_not_raise[%s]", async (mode) => {
    const c = client(mode);
    const sid = await seed(c);
    await bindPrincipal("mallory", () => c.getConversationHistory(sid));
  });
});

describe("TestFailClosedWhenDegraded", () => {
  it("test_enforce_refuses_when_ownership_cannot_be_read", async () => {
    const c = client();
    const sid = await seed(c);
    c._degraded = true;
    await c.provider.deleteSession(sid);
    await expect(bindPrincipal("mallory", () => c.getConversationHistory(sid))).rejects.toThrow(
      SessionOwnershipError,
    );
  });

  it("test_audit_keeps_serving_when_degraded", async () => {
    const c = client("audit");
    const sid = await seed(c);
    c._degraded = true;
    await c.provider.deleteSession(sid);
    await expect(bindPrincipal("mallory", () => c.getConversationHistory(sid))).rejects.toThrow(
      SessionNotFoundError,
    );
  });
});

describe("TestLLMClientDoor", () => {
  it("test_llm_client_history_load_is_gated", () =>
    strangerRefused((c, sid) => c.getConversationHistory(sid)));

  it("test_llm_client_history_save_is_gated", () =>
    strangerRefused((c, sid) => c.addMessage(sid, { role: "assistant", content: "leak" }, noMem)));
});

describe("TestFixesCompose", () => {
  it("test_a_guessed_id_no_longer_reaches_a_session", async () => {
    const c = client("enforce", { hash_session_ids: true, session_id_secret: SECRET });
    const real = await bindPrincipal("alice", async () => {
      const sid = await c.getOrCreateSession(null, "alice", "conv-1");
      await c.addMessage(sid, { role: "user", content: "private" }, noMem);
      return sid;
    });
    expect(real).not.toBe("c:conv-1:u:alice");
    await expect(bindPrincipal("mallory", () => c.getConversationHistory(real))).rejects.toThrow(
      SessionOwnershipError,
    );
  });
});

describe("TestPermissiveDefaultLeavesTheOmissionPathOpen", () => {
  const permissive = (init: SessionConfigInit = {}) =>
    client("enforce", { require_principal: false, ...init });

  it("test_a_derived_id_plus_no_principal_reaches_the_session", async () => {
    await fc.assert(
      fc.asyncProperty(name, async (user) => {
        const c = permissive({ hash_session_ids: false });
        const sid = await bindPrincipal(user, async () => {
          const s = await c.getOrCreateSession(null, user);
          await c.addMessage(s, { role: "user", content: "private" }, noMem);
          return s;
        });
        expect(sid).toBe(`u:${user}`);
        const history = await c.getConversationHistory(`u:${user}`);
        expect(history.map((m) => m.content)).toEqual(["private"]);
      }),
      runs,
    );
  });

  it("test_naming_the_wrong_principal_is_still_refused", async () => {
    const c = permissive({ hash_session_ids: false });
    const sid = await bindPrincipal("alice", () => c.getOrCreateSession(null, "alice"));
    await expect(bindPrincipal("mallory", () => c.getConversationHistory(sid))).rejects.toThrow(
      SessionOwnershipError,
    );
  });

  it("test_requiring_a_principal_closes_it", async () => {
    const c = permissive({ hash_session_ids: false, require_principal: true });
    const sid = await bindPrincipal("alice", () => c.getOrCreateSession(null, "alice"));
    await expect(c.getConversationHistory(sid)).rejects.toThrow(SessionOwnershipError);
  });

  it("test_hashing_the_id_closes_it_too", async () => {
    const c = permissive({ hash_session_ids: true, session_id_secret: SECRET });
    const sid = await bindPrincipal("alice", () => c.getOrCreateSession(null, "alice"));
    expect(sid).not.toBe("u:alice");
    await expect(c.getConversationHistory("u:alice")).rejects.toThrow();
  });
});

describe("TestSecureByDefaultBehaviour", () => {
  // Pinned to the shipped defaults rather than inherited from the environment.
  const defaults = () => client("enforce", { require_principal: false, hash_session_ids: false });

  it("test_an_unidentified_caller_is_allowed_on_defaults", async () => {
    const c = defaults();
    const sid = await seed(c, "alice");
    expect(await c.getConversationHistory(sid)).toEqual([]);
  });

  it("test_the_owner_still_reaches_their_own_session", async () => {
    const c = defaults();
    const sid = await seed(c, "alice");
    await bindPrincipal("alice", async () => {
      await c.addMessage(sid, hi, noMem);
      expect(await c.getConversationHistory(sid)).toHaveLength(1);
    });
  });

  it("test_anonymous_deployments_are_untouched", async () => {
    const c = defaults();
    const sid = await c.getOrCreateSession();
    await c.addMessage(sid, hi, noMem);
    expect(await c.getConversationHistory(sid)).toHaveLength(1);
  });

  it("test_a_stranger_is_refused_on_defaults", async () => {
    const c = defaults();
    const sid = await seed(c, "alice");
    await expect(bindPrincipal("mallory", () => c.getConversationHistory(sid))).rejects.toThrow(
      SessionOwnershipError,
    );
  });

  it("test_opting_down_restores_the_previous_behaviour", async () => {
    const c = memoryClient({ session_ownership: "open", require_principal: false });
    const sid = await seed(c, "alice");
    expect(await c.getConversationHistory(sid)).toEqual([]);
  });
});
