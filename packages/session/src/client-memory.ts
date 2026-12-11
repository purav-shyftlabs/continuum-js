// SessionClient._store_in_memory (continuum/session/client.py): the best-effort long-term memory
// write for one message, with the pre_store_filter delete-after-write fallback and on_stored.

import { logContent, logId, logOpts, pyRepr, pySlice, pyStr } from "@shyftlabs/continuum-core";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import {
  type FactFilter,
  internals,
  logger,
  type MemoryClientLike,
  type OnStored,
} from "./client-support.js";
import { SessionConnectionError } from "./exceptions.js";
import type { SessionMetadata } from "./types.js";

/** Arguments of {@link storeInMemory} (Python keyword-only arguments). */
export interface StoreInMemoryArgs {
  sessionId: string;
  message: ChatMessage;
  agentId: string | null;
  metadata: Record<string, unknown> | null;
  extractionPrompt: string | null;
  preStoreFilter: FactFilter | null;
  onStored: OnStored | null;
}

/** The SessionClient members the write needs. */
export interface StoreInMemoryHost {
  _call(method: "getSessionMetadata", sessionId: string): Promise<SessionMetadata | null>;
  readonly memoryClient: MemoryClientLike;
}

const typeName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

// The text and id of one result entry: a dict uses memory, text or str(fact).
function factPair(fact: unknown): [string, string | null] {
  if (typeof fact !== "object" || fact === null) return [pyStr(fact), null];
  const f = fact as { memory?: unknown; text?: unknown; id?: unknown };
  const text = (f.memory || f.text || pyStr(fact)) as string;
  return [text, (f.id as string | null | undefined) ?? null];
}

/**
 * Extract and store long-term memory for a single message. Never throws: failures are logged and
 * reported, so it is safe inline (sync mode) or as a background task.
 */
export async function storeInMemory(
  host: StoreInMemoryHost,
  args: StoreInMemoryArgs,
): Promise<void> {
  const { sessionId, message, agentId, metadata, preStoreFilter, onStored } = args;
  try {
    const sessionMetadata = await host._call("getSessionMetadata", sessionId);
    if (!sessionMetadata) {
      logger.warning(
        "⚠️ Cannot store memory: Session metadata not found for session_id=%s",
        sessionId ? logId(sessionId) : "none",
      );
      return;
    }
    const memoryMetadata: Record<string, unknown> = metadata ? { ...metadata } : {};
    if (sessionId) memoryMetadata.session_id = sessionId;
    if (sessionMetadata.userId) memoryMetadata._user_id = sessionMetadata.userId;
    if (agentId) memoryMetadata._agent_id = agentId;

    logger.debug(
      "🧠 Extracting memory: role=%s session=%s user=%s",
      message.role,
      sessionId ? logId(sessionId) : "none",
      sessionMetadata.userId ? logId(sessionMetadata.userId) : "none",
    );

    // The filter is handed down: the gate inside the provider stops a rejected fact before the
    // write. What follows is the fallback for anything that reaches the store regardless.
    const result = await host.memoryClient.add([ChatMessage.toDict(message)], {
      userId: sessionMetadata.userId,
      agentId,
      conversationId: sessionMetadata.conversationId,
      metadata: memoryMetadata,
      customPrompt: args.extractionPrompt,
      preStoreFilter,
    });

    // Facts the gate stopped come back looking stored; exclude them once, so neither the delete
    // path nor on_stored sees them.
    const suppressedByGate = new Set(result.suppressed ?? []);
    if (suppressedByGate.size) {
      logger.info("🚫 pre_store_filter stopped %d fact(s) before the write", suppressedByGate.size);
    }

    let storedPairs: [string, string | null][] = [];
    for (const fact of result.results) {
      const [text, id] = factPair(fact);
      if (text && !suppressedByGate.has(text)) storedPairs.push([text, id]);
    }

    // The filter can only delete what was just persisted. Every failure in that undo path fails
    // CLOSED and is logged at ERROR: a fact left in the store is worse than a lost benign one.
    if (preStoreFilter && storedPairs.length) {
      const factTexts = storedPairs.map(([t]) => t);
      let allowed: Set<string>;
      try {
        allowed = new Set(await preStoreFilter(factTexts));
      } catch (fe) {
        logger.error(
          "pre_store_filter raised (%s: %s) — rejecting all %d fact(s) from this " +
            "write, since nothing is known about their contents",
          typeName(fe),
          pyStr(fe),
          factTexts.length,
        );
        allowed = new Set();
      }

      const filteredOut = storedPairs.filter(([t]) => !allowed.has(t));
      if (filteredOut.length) {
        // Count and ids only: the text is what the filter keeps out of persistent stores.
        logger.info(
          "🚫 pre_store_filter rejected %d fact(s): %s",
          filteredOut.length,
          pyRepr(filteredOut.map(([, i]) => i || "<no id>")),
        );
      }

      const undeletable: string[] = [];
      for (const [, factId] of filteredOut) {
        if (!factId) {
          undeletable.push("<no id>");
          continue;
        }
        // Two failure signals: a delete can fail by throwing or by returning exactly false
        // (Python `ok is False`; a provider returning nothing means success).
        let ok: unknown;
        try {
          ok = await host.memoryClient.delete(factId);
        } catch (de) {
          logger.error(
            "Rejected fact %s could not be deleted (%s: %s) — it REMAINS in long-term memory",
            logId(factId),
            typeName(de),
            pyStr(de),
          );
          undeletable.push(factId);
          continue;
        }
        if (ok === false) {
          logger.error(
            "Rejected fact %s was not deleted (the provider reported failure) — it REMAINS in long-term memory",
            logId(factId),
          );
          undeletable.push(factId);
        }
      }

      if (undeletable.length) {
        logger.error(
          "%d fact(s) rejected by pre_store_filter are still stored: %s. mem0 returns no id " +
            "for some writes, and without one there is nothing to delete; remove them out of band.",
          undeletable.length,
          pyRepr(undeletable),
        );
      }

      const stillStored = new Set(undeletable);
      storedPairs = storedPairs.filter(
        ([t, i]) => allowed.has(t) || stillStored.has(i || "<no id>"),
      );
    }

    if (storedPairs.length) {
      const preview = storedPairs
        .slice(0, 3)
        .map(([t]) => pySlice(t, 0, 60))
        .join("; ");
      logger.info("✅ Memory: %s fact(s) stored — %s", storedPairs.length, logContent(preview));
    } else {
      logger.debug("🧠 Memory: no new facts extracted");
    }

    const finalFacts = storedPairs.map(([t]) => t);
    if (onStored && finalFacts.length) {
      try {
        await onStored(finalFacts);
      } catch (ce) {
        logger.warning("on_stored callback failed: %s", pyStr(ce));
      }
    }
  } catch (memError) {
    // Name check: MemoryAccessDeniedError lives above this package (agent/memory), and importing
    // it would create a package cycle (spec 05 §2).
    if ((memError as Error | null)?.name === "MemoryAccessDeniedError") {
      // A data-label policy blocked the write: the gate working as designed, not a failure.
      logger.info(
        "🛡️ Long-term memory write blocked by policy '%s' (run carried restricted data labels)",
        (memError as { context?: Record<string, unknown> }).context?.policy_name ?? null,
      );
    } else if (memError instanceof SessionConnectionError) {
      // The session store (not the vector store) is down; that cause is surfaced elsewhere.
      logger.warning(
        "Skipping long-term memory write: session store unavailable (%s). The session backend, not the vector store, is the cause.",
        pyStr(memError),
      );
    } else {
      logger.error(
        "❌ Memory storage failed: %s",
        pyStr(memError),
        logOpts({ excInfo: memError, extra: { session_id: logId(sessionId), role: message.role } }),
      );
      internals.reportError(memError, {
        context: "session_memory_storage",
        metadata: { session_id: sessionId, message_role: message.role },
      });
    }
  }
}
