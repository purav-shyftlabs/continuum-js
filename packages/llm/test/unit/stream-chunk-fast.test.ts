// TS-only: StreamChunk.parse and fromOpenaiChunk skip zod for plain text chunks; on generated input
// (valid, partial, mistyped, extra keys, tool calls, non-plain objects) they return exactly what the
// zod schema returns, or throw the same ZodError.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { StreamChunk } from "../../src/types.js";

const viaZod = (d: unknown) => {
  try {
    return { ok: StreamChunk.schema.parse(d) };
  } catch (e) {
    return { err: String(e) };
  }
};
const viaParse = (d: unknown) => {
  try {
    return { ok: StreamChunk.parse(d) };
  } catch (e) {
    return { err: String(e) };
  }
};

const value = fc.oneof(
  fc.string(),
  fc.constant(null),
  fc.constant(undefined),
  fc.integer(),
  fc.boolean(),
  fc.constant([]),
  fc.constant({}),
);
const toolCalls = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.array(
    fc.record({
      id: fc.string(),
      type: fc.constant("function"),
      function: fc.record({ name: fc.string(), arguments: fc.string() }),
    }),
    { maxLength: 2 },
  ),
  fc.constant([{ bad: 1 }]),
);
const chunk = fc.record(
  {
    id: value,
    model: value,
    content: value,
    role: value,
    finish_reason: value,
    is_finished: fc.oneof(fc.boolean(), fc.constant(undefined), fc.constant(null), fc.string()),
    tool_calls: toolCalls,
    extra: value,
  },
  { requiredKeys: [] },
);

describe("StreamChunk fast path", () => {
  it("parse matches the zod schema on generated objects", () => {
    fc.assert(
      fc.property(chunk, (d) => {
        expect(viaParse(d)).toStrictEqual(viaZod(d));
      }),
      { numRuns: 2000 },
    );
  });

  it("parse matches the zod schema on non-plain and non-object input", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          value,
          chunk.map((d) => Object.assign(Object.create({ inherited: 1 }), d)),
        ),
        (d) => {
          expect(viaParse(d)).toStrictEqual(viaZod(d));
        },
      ),
    );
  });

  it("fromOpenaiChunk equals the zod parse of the same fields", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string()),
        fc.option(fc.string()),
        fc.option(fc.string()),
        fc.option(fc.constantFrom("stop", "length", "tool_calls")),
        (id, content, role, finish) => {
          const raw = {
            id,
            model: "m",
            choices: [{ delta: { content, role }, finish_reason: finish }],
          };
          expect(StreamChunk.fromOpenaiChunk(raw as never)).toStrictEqual(
            StreamChunk.schema.parse({
              id,
              model: "m",
              content,
              role,
              tool_calls: null,
              finish_reason: finish,
              is_finished: finish != null,
            }),
          );
        },
      ),
    );
  });
});
