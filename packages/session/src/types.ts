// Port of continuum/session/types.py: session data models and their Redis serialization.
// Fields are camelCase; toDict() / fromDict() keep Python's snake_case wire keys in Python's order.
// Datetimes are PyDateTime so a Python-written timestamp (offset, naive, `Z`) re-emits byte for byte.
import { PyDateTime, pyRepr } from "@shyftlabs/continuum-core";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import { z } from "zod";

export { ChatMessage };

type Dict = Record<string, unknown>;

const valueError = (message: string): Error =>
  Object.assign(new Error(message), { name: "ValueError" });

const optionalStr = z.string().nullish();
const dict = z.record(z.unknown());

// The keys `from_dict` reads, typed as pydantic validates them.
const metadataDict = z.object({
  session_id: z.string(),
  user_id: optionalStr,
  agent_id: optionalStr,
  conversation_id: optionalStr,
  created_at: z.string(),
  last_accessed_at: z.string(),
  message_count: z.number().int().default(0),
  custom: dict.default({}),
});

/** Fields of {@link SessionMetadata}. */
export interface SessionMetadataInit {
  sessionId: string;
  userId?: string | null;
  agentId?: string | null;
  conversationId?: string | null;
  createdAt: PyDateTime;
  lastAccessedAt: PyDateTime;
  messageCount?: number;
  custom?: Dict;
}

/** Metadata for a session. Mutable: the client and providers update `lastAccessedAt` and `messageCount`. */
export class SessionMetadata {
  sessionId: string;
  userId: string | null;
  agentId: string | null;
  conversationId: string | null;
  createdAt: PyDateTime;
  lastAccessedAt: PyDateTime;
  messageCount: number;
  custom: Dict;

  constructor(init: SessionMetadataInit) {
    this.sessionId = init.sessionId;
    this.userId = init.userId ?? null;
    this.agentId = init.agentId ?? null;
    this.conversationId = init.conversationId ?? null;
    this.createdAt = init.createdAt;
    this.lastAccessedAt = init.lastAccessedAt;
    this.messageCount = init.messageCount ?? 0;
    this.custom = init.custom ?? {};
  }

  /** The Redis `:metadata` value (serialize with `pyJsonDumps`). */
  toDict(): Dict {
    return {
      session_id: this.sessionId,
      user_id: this.userId,
      agent_id: this.agentId,
      conversation_id: this.conversationId,
      created_at: this.createdAt.isoformat(),
      last_accessed_at: this.lastAccessedAt.isoformat(),
      message_count: this.messageCount,
      custom: this.custom,
    };
  }

  /** Throws on a missing key, a wrong type or a bad isoformat (corrupt metadata). */
  static fromDict(data: Dict): SessionMetadata {
    const d = metadataDict.parse(data);
    return new SessionMetadata({
      sessionId: d.session_id,
      userId: d.user_id,
      agentId: d.agent_id,
      conversationId: d.conversation_id,
      createdAt: PyDateTime.fromisoformat(d.created_at),
      lastAccessedAt: PyDateTime.fromisoformat(d.last_accessed_at),
      messageCount: d.message_count,
      // zod's record parse drops an own "__proto__" key; spread keeps it, as Python's dict does.
      custom: data.custom === undefined ? d.custom : { ...(data.custom as Dict) },
    });
  }
}

/** A session with its metadata and messages. */
export class Session {
  sessionId: string;
  metadata: SessionMetadata;
  messages: ChatMessage[];

  constructor(init: { sessionId: string; metadata: SessionMetadata; messages?: ChatMessage[] }) {
    this.sessionId = init.sessionId;
    this.metadata = init.metadata;
    this.messages = init.messages ?? [];
  }

  toDict(): Dict {
    return {
      session_id: this.sessionId,
      metadata: this.metadata.toDict(),
      messages: this.messages.map(ChatMessage.toDict),
    };
  }

  /** Messages may be message dicts or ChatMessage objects (the same thing in JS). */
  static fromDict(data: Dict): Session {
    const messages = (data.messages ?? []) as unknown[];
    return new Session({
      sessionId: z.string().parse(data.session_id),
      metadata: SessionMetadata.fromDict(data.metadata as Dict),
      messages: messages.map((m) => ChatMessage.parse(m)),
    });
  }
}

/** A message in a session with its timestamp and metadata (one Redis `:messages` list entry). */
export class SessionMessage {
  message: ChatMessage;
  timestamp: PyDateTime;
  metadata: Dict;

  constructor(init: { message: ChatMessage; timestamp: PyDateTime; metadata?: Dict }) {
    this.message = init.message;
    this.timestamp = init.timestamp;
    this.metadata = init.metadata ?? {};
  }

  toDict(): Dict {
    return {
      message: ChatMessage.toDict(this.message),
      timestamp: this.timestamp.isoformat(),
      metadata: this.metadata,
    };
  }

  /** Throws `ValueError` when `timestamp` is not a string, as Python does. */
  static fromDict(data: Dict): SessionMessage {
    const message = ChatMessage.parse(data.message);
    const ts = data.timestamp ?? null;
    if (typeof ts !== "string") {
      throw valueError(`SessionMessage is missing a valid 'timestamp' field: got ${pyRepr(ts)}`);
    }
    return new SessionMessage({
      message,
      timestamp: PyDateTime.fromisoformat(ts),
      metadata: dict.default({}).parse(data.metadata),
    });
  }
}

/** A new random (UUID4) session id. */
export function generateSessionId(): string {
  return crypto.randomUUID();
}
