// Port of continuum/llm/types.py: OpenAI-shaped messages, tool calls, responses and stream chunks.
//
// These are wire and storage objects shared with Python (Redis sessions, traces), so they are plain
// objects with snake_case keys. Each type has a same-named companion value holding its zod schema
// (Python model validation), `parse` and, where Python has `to_dict()`, `toDict`. `toDict` omits
// keys that are null or undefined exactly where Python omits None.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import { z } from "zod";
import { contentPartSchema, type MessageContent, validateContentParts } from "./content-parts.js";

/** A tool call as a raw dictionary. */
export type ToolCallDict = Record<string, unknown>;

/**
 * Provider-specific fields an upstream attached to a tool call's function (every key except `name`
 * and `arguments`), e.g. Gemini 3.x's `thought_signature`, which must come back unchanged on the
 * next turn.
 */
export function providerExtras(fn: unknown): Record<string, unknown> {
  if (fn === null || typeof fn !== "object") return {};
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fn)) if (k !== "name" && k !== "arguments") extras[k] = v;
  return extras;
}

type Schema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;
type Dict = Record<string, unknown>;

/** A function call in a message. Unknown provider keys are kept (Python `extra="allow"`). */
export interface FunctionCall {
  name: string;
  /** JSON string of arguments. */
  arguments: string;
  [extra: string]: unknown;
}

const functionCallSchema = z.object({ name: z.string(), arguments: z.string() }).passthrough();

export const FunctionCall: {
  readonly schema: Schema<FunctionCall>;
  parse(data: unknown): FunctionCall;
  /** `{name, arguments, ...extras}`; extras only when present. */
  toDict(fc: FunctionCall): Dict;
} = {
  schema: functionCallSchema,
  parse: (data) => functionCallSchema.parse(data),
  toDict: (fc) => ({ name: fc.name, arguments: fc.arguments, ...providerExtras(fc) }),
};

/** A tool call in a message. */
export interface ToolCall {
  id: string;
  type: "function";
  function: FunctionCall;
}

const toolCallSchema = z.object({
  id: z.string(),
  type: z.literal("function").default("function"),
  function: functionCallSchema,
});

export const ToolCall: {
  readonly schema: Schema<ToolCall>;
  parse(data: unknown): ToolCall;
  toDict(tc: ToolCall): Dict;
} = {
  schema: toolCallSchema,
  parse: (data) => toolCallSchema.parse(data),
  toDict: (tc) => ({ id: tc.id, type: tc.type, function: FunctionCall.toDict(tc.function) }),
};

/** A tool call as a model or a raw dictionary. */
export type ToolCallInput = ToolCall | ToolCallDict;

/** Chat message roles. */
export type ChatRole = "system" | "user" | "assistant" | "tool" | "function";

/** A chat message in a conversation. */
export interface ChatMessage {
  role: ChatRole;
  /** A string, or (TS-only) a list of text/image/file parts; see `content-parts.ts`. */
  content?: MessageContent | null;
  name?: string | null;
  tool_calls?: ToolCall[] | null;
  tool_call_id?: string | null;
  function_call?: FunctionCall | null;
}

const chatMessageSchema = z
  .object({
    role: z.enum(["system", "user", "assistant", "tool", "function"]),
    content: z.union([z.string(), z.array(contentPartSchema)]).nullish(),
    name: z.string().nullish(),
    tool_calls: z.array(toolCallSchema).nullish(),
    tool_call_id: z.string().nullish(),
    function_call: functionCallSchema.nullish(),
  })
  .superRefine((m, ctx) => {
    // TS-only part lists: the whole-list rules (non-empty, media on user messages only).
    if (!Array.isArray(m.content)) return;
    try {
      validateContentParts(m.content, m.role);
    } catch (e) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["content"],
        message: (e as Error).message,
      });
    }
  });

export const ChatMessage: {
  readonly schema: Schema<ChatMessage>;
  parse(data: unknown): ChatMessage;
  /** The provider-API dictionary: `role`, then each other field only when not null. */
  toDict(message: ChatMessage): Dict;
} = {
  schema: chatMessageSchema,
  parse: (data) => chatMessageSchema.parse(data),
  toDict(m) {
    const result: Dict = { role: m.role };
    if (m.content != null) result.content = m.content;
    if (m.name != null) result.name = m.name;
    if (m.tool_calls != null) result.tool_calls = m.tool_calls.map(ToolCall.toDict);
    if (m.tool_call_id != null) result.tool_call_id = m.tool_call_id;
    if (m.function_call != null) result.function_call = FunctionCall.toDict(m.function_call);
    return result;
  },
};

/** A function the model can call. */
export interface FunctionDefinition {
  name: string;
  description?: string | null;
  parameters?: Dict;
}

const functionDefinitionSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  parameters: z.record(z.unknown()).default({}),
});

export const FunctionDefinition: {
  readonly schema: Schema<FunctionDefinition>;
  parse(data: unknown): FunctionDefinition;
  /** `{name}`, plus `description` if non-empty, plus `parameters` if non-empty. */
  toDict(fd: FunctionDefinition): Dict;
} = {
  schema: functionDefinitionSchema,
  parse: (data) => functionDefinitionSchema.parse(data),
  toDict(fd) {
    const result: Dict = { name: fd.name };
    if (fd.description) result.description = fd.description;
    if (fd.parameters && Object.keys(fd.parameters).length > 0) result.parameters = fd.parameters;
    return result;
  },
};

/** A tool the model can use. */
export interface ToolDefinition {
  type: "function";
  function: FunctionDefinition;
}

const toolDefinitionSchema = z.object({
  type: z.literal("function").default("function"),
  function: functionDefinitionSchema,
});

export const ToolDefinition: {
  readonly schema: Schema<ToolDefinition>;
  parse(data: unknown): ToolDefinition;
  toDict(td: ToolDefinition): Dict;
} = {
  schema: toolDefinitionSchema,
  parse: (data) => toolDefinitionSchema.parse(data),
  toDict: (td) => ({ type: td.type, function: FunctionDefinition.toDict(td.function) }),
};

/** Token usage statistics for a completion. */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

const usageSchema = z.object({
  prompt_tokens: z.number().int().default(0),
  completion_tokens: z.number().int().default(0),
  total_tokens: z.number().int().default(0),
});

export const Usage: { readonly schema: Schema<Usage>; parse(data: unknown): Usage } = {
  schema: usageSchema,
  parse: (data) => usageSchema.parse(data),
};

// Structural views of the SDK objects the constructors read (openai / @anthropic-ai/sdk shapes).

/** An OpenAI tool call (or streaming tool-call delta). */
export interface OpenAIToolCallLike {
  id?: string | null;
  type?: string | null;
  function?: { name?: string | null; arguments?: string | null; [extra: string]: unknown } | null;
}

/** An OpenAI chat completion. */
export interface OpenAIResponseLike {
  id?: string | null;
  model: string;
  choices?:
    | {
        message?: {
          content?: string | null;
          role?: string | null;
          tool_calls?: OpenAIToolCallLike[] | null;
          function_call?: { name: string; arguments: string } | null;
        } | null;
        finish_reason?: string | null;
      }[]
    | null;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
}

/** An OpenAI streaming chunk. */
export interface OpenAIChunkLike {
  id?: string | null;
  model?: string | null;
  choices?:
    | {
        delta?: {
          content?: string | null;
          role?: string | null;
          tool_calls?: OpenAIToolCallLike[] | null;
        } | null;
        finish_reason?: string | null;
      }[]
    | null;
}

/** An Anthropic message. */
export interface AnthropicMessageLike {
  id?: string | null;
  content: (
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: unknown }
    | { type: string; [k: string]: unknown }
  )[];
  usage?: { input_tokens: number; output_tokens: number } | null;
  stop_reason?: string | null;
}

/** Anthropic `tool_use` blocks as tool calls; `arguments` is Python's `json.dumps(input)`. */
function anthropicToolCalls(response: AnthropicMessageLike): ToolCall[] | null {
  const calls: ToolCall[] = [];
  for (const block of response.content) {
    if (block.type !== "tool_use") continue;
    const b = block as { id: string; name: string; input: unknown };
    calls.push({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: pyJsonDumps(b.input) },
    });
  }
  return calls.length ? calls : null;
}

/** Python `finish_reason_map.get(stop_reason or "", stop_reason)`. */
const mapFinish = (
  map: Record<string, string>,
  reason: string | null | undefined,
): string | null =>
  Object.hasOwn(map, reason || "") ? (map[reason || ""] as string) : (reason ?? null);

const ANTHROPIC_FINISH = {
  end_turn: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  stop_sequence: "stop",
};
// The streaming map has no stop_sequence entry, so it passes through unchanged (as in Python).
const { stop_sequence: _, ...ANTHROPIC_STREAM_FINISH } = ANTHROPIC_FINISH;

/** `model_dump()` of the SDK object: a plain copy, or null when it cannot be cloned. */
function dump(response: unknown): Dict | null {
  try {
    const copy = structuredClone(response);
    return copy !== null && typeof copy === "object" ? (copy as Dict) : null;
  } catch {
    return null;
  }
}

/** A complete response from an LLM. */
export interface LLMResponse {
  id: string | null;
  model: string;
  content: string | null;
  role: string;
  tool_calls: ToolCall[] | null;
  function_call: FunctionCall | null;
  usage: Usage | null;
  finish_reason: string | null;
  raw_response: Dict | null;
}

const llmResponseSchema = z.object({
  id: z.string().nullable().default(null),
  model: z.string(),
  content: z.string().nullable().default(null),
  role: z.string().default("assistant"),
  tool_calls: z.array(toolCallSchema).nullable().default(null),
  function_call: functionCallSchema.nullable().default(null),
  usage: usageSchema.nullable().default(null),
  finish_reason: z.string().nullable().default(null),
  raw_response: z.record(z.unknown()).nullable().default(null),
});

export const LLMResponse: {
  readonly schema: Schema<LLMResponse>;
  parse(data: unknown): LLMResponse;
  /** From an OpenAI SDK response (also used for Gemini's OpenAI-compatible endpoint). */
  fromOpenaiResponse(response: OpenAIResponseLike): LLMResponse;
  /** From an Anthropic SDK message: the last text block wins; no raw_response. */
  fromAnthropicResponse(response: AnthropicMessageLike, model: string): LLMResponse;
} = {
  schema: llmResponseSchema,
  parse: (data) => llmResponseSchema.parse(data),
  fromOpenaiResponse(response) {
    const choice = response.choices?.length ? response.choices[0] : null;
    const message = choice ? choice.message : null;
    const toolCalls = message?.tool_calls?.length
      ? message.tool_calls.map((tc) => ({
          id: tc.id,
          type: tc.type,
          function: {
            name: tc.function?.name,
            arguments: tc.function?.arguments,
            ...providerExtras(tc.function),
          },
        }))
      : null;
    const fc = message?.function_call;
    const usage = response.usage;
    return llmResponseSchema.parse({
      id: response.id,
      model: response.model,
      content: message ? message.content : null,
      role: message ? message.role : "assistant",
      tool_calls: toolCalls,
      function_call: fc ? { name: fc.name, arguments: fc.arguments } : null,
      usage: usage
        ? {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
          }
        : null,
      finish_reason: choice ? choice.finish_reason : null,
      raw_response: dump(response),
    });
  },
  fromAnthropicResponse(response, model) {
    let text: string | null = null;
    for (const block of response.content) {
      if (block.type === "text") text = (block as { text: string }).text;
    }
    const u = response.usage;
    return llmResponseSchema.parse({
      id: response.id,
      model,
      content: text,
      role: "assistant",
      tool_calls: anthropicToolCalls(response),
      usage: u
        ? {
            prompt_tokens: u.input_tokens,
            completion_tokens: u.output_tokens,
            total_tokens: u.input_tokens + u.output_tokens,
          }
        : null,
      finish_reason: mapFinish(ANTHROPIC_FINISH, response.stop_reason),
    });
  },
};

/** A single chunk from a streaming response. */
export interface StreamChunk {
  id: string | null;
  model: string | null;
  content: string | null;
  role: string | null;
  tool_calls: ToolCall[] | null;
  finish_reason: string | null;
  is_finished: boolean;
}

const streamChunkSchema = z.object({
  id: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  content: z.string().nullable().default(null),
  role: z.string().nullable().default(null),
  tool_calls: z.array(toolCallSchema).nullable().default(null),
  finish_reason: z.string().nullable().default(null),
  is_finished: z.boolean().default(false),
});

const CHUNK_STRING_KEYS = ["id", "model", "content", "role", "finish_reason"] as const;
const CHUNK_KEYS: ReadonlySet<string> = new Set([
  ...CHUNK_STRING_KEYS,
  "tool_calls",
  "is_finished",
]);

/**
 * `streamChunkSchema.parse(data)`, without zod for the common chunk (a plain object of the chunk's
 * own keys, strings or null, no tool calls): the same object zod builds (keys in schema order,
 * defaults filled in). Anything else goes through zod, so errors and tool-call parsing are zod's.
 * Every streamed token makes a chunk, so this is on the per-token path.
 */
function parseStreamChunk(data: unknown): StreamChunk {
  if (
    data !== null &&
    typeof data === "object" &&
    Object.getPrototypeOf(data) === Object.prototype
  ) {
    const d = data as Record<string, unknown>;
    let plain =
      d.tool_calls == null && (d.is_finished === undefined || typeof d.is_finished === "boolean");
    for (const k of CHUNK_STRING_KEYS) {
      const v = d[k];
      if (!plain) break;
      if (v != null && typeof v !== "string") plain = false;
    }
    if (plain) for (const k in d) if (!CHUNK_KEYS.has(k)) plain = false;
    if (plain) {
      return {
        id: (d.id as string | null | undefined) ?? null,
        model: (d.model as string | null | undefined) ?? null,
        content: (d.content as string | null | undefined) ?? null,
        role: (d.role as string | null | undefined) ?? null,
        tool_calls: null,
        finish_reason: (d.finish_reason as string | null | undefined) ?? null,
        is_finished: (d.is_finished as boolean | undefined) ?? false,
      };
    }
  }
  return streamChunkSchema.parse(data);
}

export const StreamChunk: {
  readonly schema: Schema<StreamChunk>;
  parse(data: unknown): StreamChunk;
  /** From an OpenAI SDK streaming chunk (also used for Gemini's OpenAI-compatible endpoint). */
  fromOpenaiChunk(chunk: OpenAIChunkLike): StreamChunk;
  /** The final chunk of an Anthropic stream, from the completed message. */
  fromAnthropicResponse(response: AnthropicMessageLike, model: string): StreamChunk;
} = {
  schema: streamChunkSchema,
  parse: (data) => parseStreamChunk(data),
  fromOpenaiChunk(chunk) {
    const choice = chunk.choices?.length ? chunk.choices[0] : null;
    const delta = choice ? choice.delta : null;
    const toolCalls = delta?.tool_calls?.length
      ? delta.tool_calls
          .filter((tc) => tc.function)
          .map((tc) => ({
            id: tc.id || "",
            type: tc.type || "function",
            function: {
              name: tc.function?.name || "",
              arguments: tc.function?.arguments || "",
              ...providerExtras(tc.function),
            },
          }))
      : null;
    return parseStreamChunk({
      id: chunk.id,
      model: chunk.model,
      content: delta ? delta.content : null,
      role: delta ? delta.role : null,
      tool_calls: toolCalls?.length ? toolCalls : null,
      finish_reason: choice ? choice.finish_reason : null,
      is_finished: choice ? choice.finish_reason != null : false,
    });
  },
  fromAnthropicResponse(response, model) {
    return streamChunkSchema.parse({
      model,
      content: null,
      tool_calls: anthropicToolCalls(response),
      finish_reason: mapFinish(ANTHROPIC_STREAM_FINISH, response.stop_reason),
      is_finished: true,
    });
  },
};
